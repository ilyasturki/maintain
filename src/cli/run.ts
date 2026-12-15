import { embeddedUiDir, startServer } from '../api/server.ts'
import {
    type QueryEnv,
    getFindingDetail,
    getStatus,
    listAppSummaries,
    listEvents,
    listFindings,
} from '../api/queries.ts'
import type { FindingFilters, FindingSummary } from '../api/types.ts'
import type { Ctx } from '../core/ctx.ts'
import { configDir as configDirOf, homeDir, openHome } from '../core/db.ts'
import { ConfigError, UsageError, UserError } from '../core/errors.ts'
import { resolveFindingId, setIntent, transition } from '../core/finding.ts'
import { setGlobalPause } from '../core/meta.ts'
import {
    addApp,
    removeApp,
    requireApp,
    scannableApps,
    setPaused,
} from '../core/registry.ts'
import { scan } from '../core/scan.ts'
import {
    type Intent,
    type Json,
    WATCHERS,
    type Watcher,
} from '../core/types.ts'
import { DETECTORS } from '../detectors/index.ts'
import { type Style, ago, paint, stripAnsi, table } from './format.ts'

export type CliIo = {
    env: Record<string, string | undefined>
    ctx: Ctx
    out(text: string): void
    err(text: string): void
    color: boolean
    version: string
    sourceDir: string
}

const HELP = `maintain: keeps your apps maintained, with a deterministic findings engine

Usage: maintain <command> [options]

Commands:
  add <path>...                 register the git repositories at these paths
  apps                          list registered apps
  remove <app>                  unregister an app and drop its findings
  scan [app...] [--watcher w]   run the detectors now
  status                        one line per app: open findings, last scan
  findings [app] [--state s] [--watcher w]
                                list findings (default: every state still open)
  show <finding>                one finding with its events and attempts
  dismiss <finding>             ignore a finding, even while detectors report it
  reopen <finding>              reopen a dismissed finding
  approve <finding>             approve a proposed fix
  reject <finding>              reject a proposed fix
  undo <finding>                ask to undo a merged fix
  fix <finding>                 ask for a fix now (open or needs_you finding)
  pause [app]                   stop the tool acting, on one app or on all
  resume [app]                  lift a pause
  log [app] [--limit n]         the audit log, oldest first
  serve [--port n] [--host h]   web app and JSON API (default 127.0.0.1:4680)

Options:
  --json       machine-readable output on every read command
  --help       show this help
  --version    show the version

Exit codes: 0 fine, 1 error, 2 usage.
Environment: MAINTAIN_HOME holds the database (default $XDG_STATE_HOME/maintain).
`

type Parsed = {
    args: string[]
    flags: Map<string, string | true>
}

const VALUE_FLAGS = new Set(['state', 'watcher', 'port', 'host', 'limit'])
const BOOLEAN_FLAGS = new Set(['json', 'help', 'version'])

function evidenceLines(evidence: Json): string[] {
    if (typeof evidence !== 'object' || evidence === null) return []
    if (Array.isArray(evidence)) return []
    const { severityRules, advisories, ...rest } = evidence
    const lines = ['', 'evidence:']
    for (const [key, value] of Object.entries(rest))
        lines.push(`  ${key}: ${JSON.stringify(value)}`)
    if (Array.isArray(severityRules)) {
        lines.push('', 'severity rules:')
        for (const rule of severityRules) lines.push(`  ${String(rule)}`)
    }
    if (Array.isArray(advisories)) {
        lines.push('', 'advisories:')
        for (const item of advisories) {
            const a = item as Record<string, Json>
            const aliases = (a.aliases as string[]).join(', ')
            lines.push(
                `  ${String(a.id)}${aliases ? ` (${aliases})` : ''}`,
                `    ${String(a.summary)}`,
                `    CVSS ${a.cvss ?? 'unknown'} ${a.vector ?? ''}`.trimEnd(),
                `    installed ${String(a.installed)}, fixed in ${a.fixed ?? 'no release'}`,
            )
        }
    }
    return lines
}

function parse(argv: string[]): Parsed {
    const args: string[] = []
    const flags = new Map<string, string | true>()
    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i] as string
        if (arg === '-h') flags.set('help', true)
        else if (arg === '-V') flags.set('version', true)
        else if (/^-[A-Za-z]/.test(arg))
            throw new UsageError(`unknown option ${arg}`)
        else if (arg.startsWith('--')) {
            const [name, inline] = arg.slice(2).split(/=(.*)/s, 2) as [
                string,
                string | undefined,
            ]
            if (BOOLEAN_FLAGS.has(name)) flags.set(name, true)
            else if (VALUE_FLAGS.has(name)) {
                const value = inline ?? argv[++i]
                if (value === undefined || value.startsWith('--'))
                    throw new UsageError(`--${name} needs a value`)
                flags.set(name, value)
            } else throw new UsageError(`unknown option --${name}`)
        } else args.push(arg)
    }
    return { args, flags }
}

function flag(parsed: Parsed, name: string): string | undefined {
    const value = parsed.flags.get(name)
    return typeof value === 'string' ? value : undefined
}

function need(parsed: Parsed, what: string, count = 1): string[] {
    if (parsed.args.length < count) throw new UsageError(`missing ${what}`)
    return parsed.args
}

function severityPaint(style: Style, severity: string, text: string): string {
    if (severity === 'critical' || severity === 'high')
        return paint(style, 'red', text)
    if (severity === 'medium') return paint(style, 'yellow', text)
    return paint(style, 'dim', text)
}

function findingRows(style: Style, findings: FindingSummary[]): string {
    if (findings.length === 0) return 'no findings'
    return table(
        findings.map((f) => [
            f.id.slice(0, 8),
            severityPaint(style, f.severity, f.severity),
            f.state,
            f.appId,
            f.detector,
            f.title,
        ]),
        stripAnsi,
    )
}

export async function runCli(argv: string[], io: CliIo): Promise<number> {
    const style: Style = { color: io.color }
    try {
        const parsed = parse(argv)
        if (parsed.flags.has('version')) {
            io.out(`${io.version}\n`)
            return 0
        }
        const [command, ...rest] = parsed.args
        if (
            parsed.flags.has('help')
            || command === undefined
            || command === 'help'
        ) {
            io.out(HELP)
            return command === undefined && !parsed.flags.has('help') ? 2 : 0
        }
        parsed.args = rest
        const json = parsed.flags.has('json')
        const print = (value: unknown, text: () => string): void =>
            io.out(`${json ? JSON.stringify(value, null, 2) : text()}\n`)

        const home = homeDir(io.env)
        const configDirectory = configDirOf(io.env)
        if (!COMMANDS.has(command))
            throw new UsageError(
                `unknown command "${command}": see \`maintain --help\``,
            )
        const db = openHome(home)
        const env: QueryEnv = {
            db,
            ctx: io.ctx,
            configDir: configDirectory,
            version: io.version,
        }
        const now = (): Date => io.ctx.now()
        try {
            switch (command) {
                case 'add': {
                    const paths = need(parsed, 'a path')
                    const added: {
                        id: string
                        path: string
                        created: boolean
                        stacks: string[]
                    }[] = []
                    for (const path of paths) {
                        const { app, created } = await addApp(db, io.ctx, path)
                        added.push({
                            id: app.id,
                            path: app.path,
                            created,
                            stacks: app.stacks,
                        })
                    }
                    print({ added }, () =>
                        added
                            .map(
                                (a) =>
                                    `${a.created ? 'added' : 'already added'} ${a.id} (${a.path})`,
                            )
                            .join('\n'),
                    )
                    return 0
                }
                case 'apps': {
                    const apps = await listAppSummaries(env)
                    print({ apps }, () =>
                        apps.length === 0 ?
                            'no apps: `maintain add <path>`'
                        :   table(
                                apps.map((a) => [
                                    a.id,
                                    a.tier,
                                    a.stacks.join(',') || '-',
                                    a.remote ?? '-',
                                    a.path,
                                    a.tierReasons.join('; '),
                                ]),
                            ),
                    )
                    return 0
                }
                case 'remove': {
                    const app = requireApp(
                        db,
                        need(parsed, 'an app')[0] as string,
                    )
                    removeApp(db, io.ctx, app)
                    print({ removed: app.id }, () => `removed ${app.id}`)
                    return 0
                }
                case 'scan': {
                    const watcher = flag(parsed, 'watcher')
                    if (watcher && !WATCHERS.includes(watcher as Watcher))
                        throw new UsageError(
                            `unknown watcher "${watcher}" (${WATCHERS.join(', ')})`,
                        )
                    const apps =
                        parsed.args.length > 0 ?
                            parsed.args.map((name) => requireApp(db, name))
                        :   await scannableApps(db, io.ctx, configDirectory)
                    const runs = await scan(db, io.ctx, apps, {
                        detectors: DETECTORS,
                        watchers: watcher ? [watcher as Watcher] : undefined,
                    })
                    print({ runs }, () =>
                        runs.length === 0 ?
                            'nothing to scan'
                        :   table(
                                runs.map((r) => [
                                    r.appId,
                                    r.detector,
                                    r.ok ?
                                        `${r.found} found`
                                    :   paint(
                                            style,
                                            'red',
                                            `failed: ${r.error}`,
                                        ),
                                ]),
                                stripAnsi,
                            ),
                    )
                    return runs.some((r) => !r.ok) ? 1 : 0
                }
                case 'status': {
                    const status = await getStatus(env)
                    print(status, () => {
                        const lines: string[] = []
                        if (status.paused)
                            lines.push(
                                paint(
                                    style,
                                    'yellow',
                                    'paused: nothing acts until `maintain resume`',
                                ),
                            )
                        lines.push(
                            status.apps.length === 0 ?
                                'no apps: `maintain add <path>`'
                            :   table([
                                    [
                                        'APP',
                                        'CRIT',
                                        'HIGH',
                                        'MED',
                                        'LOW',
                                        'INFO',
                                        'LAST SCAN',
                                        '',
                                    ],
                                    ...status.apps.map((a) => [
                                        a.id,
                                        String(a.openFindings.critical),
                                        String(a.openFindings.high),
                                        String(a.openFindings.medium),
                                        String(a.openFindings.low),
                                        String(a.openFindings.info),
                                        ago(a.lastScan, now()),
                                        a.paused ? 'paused' : '',
                                    ]),
                                ]),
                        )
                        return lines.join('\n')
                    })
                    return 0
                }
                case 'findings': {
                    const filters: FindingFilters = {}
                    if (parsed.args[0])
                        filters.app = requireApp(db, parsed.args[0]).id
                    const state = flag(parsed, 'state')
                    if (state) filters.state = state as FindingFilters['state']
                    const watcher = flag(parsed, 'watcher')
                    if (watcher) filters.watcher = watcher as Watcher
                    const findings = listFindings(db, filters)
                    print({ findings }, () => findingRows(style, findings))
                    return 0
                }
                case 'show': {
                    const finding = resolveFindingId(
                        db,
                        need(parsed, 'a finding id')[0] as string,
                    )
                    const detail = getFindingDetail(db, finding.id)
                    print({ finding: detail }, () => {
                        const lines = [
                            `${detail.title}`,
                            table([
                                ['id', detail.id],
                                ['app', detail.appId],
                                ['detector', detail.detector],
                                ['severity', detail.severity],
                                [
                                    'state',
                                    detail.state
                                        + (detail.intent ?
                                            ` (intent: ${detail.intent})`
                                        :   ''),
                                ],
                                ['fix', detail.fix],
                                ['first seen', detail.firstSeen],
                                ['last seen', detail.lastSeen],
                            ]),
                            '',
                            detail.detail,
                            ...evidenceLines(detail.evidence),
                        ]
                        if (detail.attemptLog.length > 0)
                            lines.push(
                                '',
                                'attempts:',
                                table(
                                    detail.attemptLog.map((a) => [
                                        `#${a.n}`,
                                        a.how,
                                        a.outcome ?? 'running',
                                        `${a.proofs.filter((p) => p.ok).length}/${a.proofs.length} proofs`,
                                    ]),
                                ),
                            )
                        lines.push(
                            '',
                            'events:',
                            table(
                                detail.events.map((e) => [
                                    e.ts,
                                    e.actor,
                                    e.action,
                                ]),
                            ),
                        )
                        return lines.join('\n')
                    })
                    return 0
                }
                case 'dismiss':
                case 'reopen': {
                    const finding = resolveFindingId(
                        db,
                        need(parsed, 'a finding id')[0] as string,
                    )
                    const updated = transition(
                        db,
                        finding.id,
                        command === 'dismiss' ? 'dismissed' : 'open',
                        {
                            actor: 'user',
                            now: now(),
                        },
                    )
                    print(
                        { finding: updated },
                        () =>
                            `${updated.id.slice(0, 8)} is now ${updated.state}`,
                    )
                    return 0
                }
                case 'approve':
                case 'reject':
                case 'undo':
                case 'fix': {
                    const finding = resolveFindingId(
                        db,
                        need(parsed, 'a finding id')[0] as string,
                    )
                    const updated = setIntent(
                        db,
                        finding.id,
                        command as Intent,
                        { actor: 'user', now: now() },
                    )
                    print(
                        { finding: updated },
                        () => `${updated.id.slice(0, 8)}: ${command} recorded`,
                    )
                    return 0
                }
                case 'pause':
                case 'resume': {
                    const paused = command === 'pause'
                    if (parsed.args[0]) {
                        const app = setPaused(
                            db,
                            io.ctx,
                            requireApp(db, parsed.args[0]),
                            paused,
                        )
                        print(
                            { app: app.id, paused },
                            () => `${paused ? 'paused' : 'resumed'} ${app.id}`,
                        )
                    } else {
                        setGlobalPause(db, paused, now())
                        print({ paused }, () =>
                            paused ? 'paused everything' : 'resumed',
                        )
                    }
                    return 0
                }
                case 'log': {
                    const app =
                        parsed.args[0] ?
                            requireApp(db, parsed.args[0]).id
                        :   undefined
                    const limit = flag(parsed, 'limit')
                    const events = listEvents(db, {
                        app,
                        limit: limit ? Number(limit) : 50,
                    }).toReversed()
                    print({ events }, () =>
                        events.length === 0 ?
                            'no events'
                        :   table(
                                events.map((e) => [
                                    e.ts,
                                    e.appId ?? '-',
                                    e.actor,
                                    e.action,
                                    e.findingId?.slice(0, 8) ?? '',
                                ]),
                            ),
                    )
                    return 0
                }
                case 'serve': {
                    const port = Number(flag(parsed, 'port') ?? 4680)
                    if (!Number.isInteger(port) || port < 0 || port > 65535)
                        throw new UsageError('--port must be 0 to 65535')
                    const host = flag(parsed, 'host') ?? '127.0.0.1'
                    const server = startServer({
                        env,
                        port,
                        host,
                        uiDir: embeddedUiDir(io.sourceDir),
                    })
                    io.out(
                        `maintain listening on http://${host}:${server.port}\n`,
                    )
                    await new Promise<never>(() => {})
                    return 0
                }
            }
            return 0
        } finally {
            if (command !== 'serve') db.close()
        }
    } catch (error) {
        if (error instanceof UsageError) {
            io.err(`maintain: ${error.message}\n`)
            return 2
        }
        if (error instanceof UserError || error instanceof ConfigError) {
            io.err(`maintain: ${error.message}\n`)
            return 1
        }
        io.err(
            `maintain: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`,
        )
        return 1
    }
}

const COMMANDS = new Set([
    'add',
    'apps',
    'remove',
    'scan',
    'status',
    'findings',
    'show',
    'dismiss',
    'reopen',
    'approve',
    'reject',
    'undo',
    'fix',
    'pause',
    'resume',
    'log',
    'serve',
])
