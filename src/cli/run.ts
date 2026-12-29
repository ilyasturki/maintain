import { publicFetch } from '../fix/outside.ts'
import { join } from 'node:path'
import {
    type QueryEnv,
    getFindingDetail,
    getStatus,
    listAppSummaries,
    listEvents,
} from '../api/queries.ts'
import type { Disabled, FindingFilters, FindingSummary } from '../api/types.ts'
import { listAttempts } from '../core/attempts.ts'
import { stopWork } from '../core/changes.ts'
import type { Ctx } from '../core/ctx.ts'
import {
    configDir as configDirOf,
    homeDir,
    openDb,
    openHome,
} from '../core/db.ts'
import { type Throwaway, dryCtx, lookCtx, throwaway } from '../core/dry.ts'
import { discard } from '../core/discard.ts'
import {
    ConfigError,
    DryRefusal,
    UsageError,
    UserError,
} from '../core/errors.ts'
import { modeOf } from './mode.ts'
import { resolveFindingId, setIntent, transition } from '../core/finding.ts'
import { TOO_LATE, sendingOf } from '../core/sending.ts'
import { setGlobalPause } from '../core/meta.ts'
import {
    type App,
    addApp,
    listApps,
    removeApp,
    requireApp,
    scannableApps,
    setMode,
    setPaused,
    setTier,
} from '../core/registry.ts'
import { resolvePolicy } from '../core/policy.ts'
import { scan } from '../core/scan.ts'
import {
    nextCandidates,
    planFix,
    processIntent,
    processQueue,
} from '../fix/index.ts'
import { dropSettings } from '../fix/settings.ts'
import type { FixEnv } from '../fix/env.ts'
import { isLocked } from '../fix/lock.ts'
import {
    type Intent,
    type Json,
    MODES,
    SEVERITIES,
    type Severity,
    type Mode,
    WATCHERS,
    type Watcher,
} from '../core/types.ts'
import { DETECTORS } from '../detectors/index.ts'
import {
    type ProdFlags,
    checkProd,
    configFromFlags,
    listProd,
    reportText,
    writeGlobal,
} from './prod.ts'
import { loadProdGlobal } from '../core/prod-config.ts'
import {
    describeProposal,
    homepageOf,
    normaliseOrigin,
    propose,
    type Proposal,
    proposalConfig,
} from './prod-discover.ts'
import { runDoctor } from '../daemon/doctor.ts'
import { startProgram } from './start.ts'
import { BRAND } from '../core/brand.ts'
import { discover } from '../daemon/discover.ts'
import { loadGlobalSettings } from '../daemon/global.ts'
import { planApp } from '../daemon/scan-phase.ts'
import { lowerPriority } from '../daemon/priority.ts'
import { dueRows } from '../daemon/scan-phase.ts'
import { expiryFrom } from '../core/expiry.ts'
import { planNext, reviewPlan } from '../review/due.ts'
import { kindsFor } from '../review/schedule.ts'
import { runReview } from '../review/run.ts'
import { jobDueRows, jobsCommand, listRows } from './jobs.ts'
import { listReviews, spentThisMonth } from '../review/store.ts'
import { REVIEW_KINDS, type ReviewKind } from '../review/types.ts'
import { evidenceRows } from '../core/evidence.ts'
import { causesOf } from '../core/rank.ts'
import { countsLine, rankedFindings, todayLines, todayText } from './today.ts'
import { runInit } from './init.ts'
import { HOST, INTERVAL_S, PORT, removeUnit, writeUnit } from './unit.ts'
import { actorLabel, eventLabel, intentExit, intentText } from './words.ts'
import { describeTick, runTick } from '../daemon/tick.ts'
import { type TickEnv, fixEnvOf } from '../daemon/types.ts'
import { daemonLockPath, readLock } from '../daemon/lock.ts'
import { recoverInterrupted } from '../fix/recover.ts'
import { listWatchers } from '../daemon/watchers.ts'
import { channelNames } from '../notify/channels.ts'
import { flushOutbox, digestFromState, queueDigest } from '../notify/phase.ts'
import { reach } from '../notify/reach.ts'
import { TIERS, type Tier } from '../core/types.ts'
import { existsSync } from 'node:fs'
import { constants } from 'node:os'
import {
    type Style,
    ago,
    paint,
    plural,
    setTableWidth,
    stripAnsi,
    table,
    until,
    wrap,
    couldNotRunLines,
} from './format.ts'
import { archivedLines, tierTable } from './tier-text.ts'
import { COMMAND_HELP } from './help.ts'
import type { RunSummary } from '../core/scan.ts'
import { plainReason } from '../notify/text.ts'

export type CliIo = {
    env: Record<string, string | undefined>
    ctx: Ctx
    out(text: string): void
    err(text: string): void
    color: boolean
    version: string
    sourceDir: string
    execPath?: string
    which?: (tool: string) => string | null
    confirm?: (question: string) => Promise<boolean>
    ask?: (question: string, fallback: string) => Promise<string>
    columns?: number
}

const HELP = `${BRAND}: keeps your apps maintained, with a deterministic findings engine

Usage: maintain <command> [options]

Commands:
  add <path>...                 register the git repositories at these paths
  apps                          list registered apps
  remove <app>                  unregister an app and drop its findings
  scan [app...] [--watcher w]   run the detectors now
  status [app]                  one line per app: open findings, last scan
  today                         what to do today: five lines at most (also: maintain)
  findings [app] [--state s] [--watcher w] [--severity s] [--top n]
                                list findings, most important first (default:
                                every state still open)
  show <finding>                one finding with its events and attempts
  dismiss <finding> [--reason r] [--for 90d]
                                ignore a finding, even while detectors report it;
                                --for ends the dismissal after that long
  reopen <finding>              bring back a dismissed finding, or one waiting on you
  approve <finding>             approve a proposed fix and merge it
  reject <finding> [--reason t] close a proposed fix and remember why
  undo <finding> [--reason t]   revert a merged fix and remember why
  fix [<finding> | --next | --pending] [--dry-run]
                                fix one finding now, the next eligible one, or
                                run the whole queue; --dry-run only prints the plan
  attempts <finding>            every fix attempt with its proofs
  pause [app]                   stop the tool acting, on one app or on all
  resume [app]                  lift a pause
  log [app] [--limit n]         the audit log, oldest first
  start [--port n] [--host h]   the web page and the work, in one program (default
                                127.0.0.1:4680); prints a login that works once
  serve                         the same as start
  run                           one tick now: scan what is due, check production,
                                fix what is allowed, review when due, notify
  due                           what runs when: last run, next run and why
  daemon                        the same as start
  install --systemd [--dir d]   write a user service unit (enables nothing)
  init [<dir>...] [--yes]       guided first run: look, choose, notify, keep running
  uninstall [--data]            stop and remove the service; --data deletes the state
  discover <dir>... [--depth n] [--yes]
                                find git repositories and add them
  tier <app> <tier>             set an app's tier: prod, side or archived
  prod add <app> [url] [--path /p]... [--expect text] [--yes]
       [--version-path p --version-key k [--compare package|sha]]
                                watch an app in production (public urls only)
  prod list | remove <app> | check <app>
  prod discover [--yes]         propose every unwatched app that has a homepage
                                list, stop or run the production probes now
  review <app> [--kind k] [--dry-run]
                                run an agent review now (kinds: security, health,
                                ideas, bugs; default those of the app's job);
                                --dry-run prints what the agent would be given
  reviews [app]                 past reviews with cost, time, kept and dropped items;
                                --plan lists the next ten planned reviews
  jobs [list | run <job> [app] [--dry-run] | new <check|agent> <name>
       | lint [file] | trust <app> <job> | retry <job> | disable <job> | enable <job>]
                                your own always-on jobs, from files in your config folder
  mode [<app>... | --all | --tier t] <propose|auto>
                                choose what the tool may do on apps
  watchers [app]                every watcher and detector: state, interval, last run
  digest [--print]              send the digest now, or only print it
  doctor                        check the tools and the state the tool needs

Options:
  --json       machine-readable output on every read command
  --help       show this help
  --version    show the version
  --live       do it for real when ${BRAND} is started from its source code, where
               every command that changes something is a dry run (a service
               that systemd starts is not)
  --dry-run    change nothing: start shows the pages on a copy of what it knows

Exit codes: 0 fine, 1 error, 2 usage; 3 for a fix that was skipped or parked.
Environment: MAINTAIN_HOME holds the database (default $XDG_STATE_HOME/maintain).
`

type Parsed = {
    args: string[]
    flags: Map<string, string | true>
    paths: string[]
}

const VALUE_FLAGS = new Set([
    'state',
    'watcher',
    'port',
    'host',
    'limit',
    'depth',
    'dir',
    'interval',
    'reason',
    'path',
    'expect',
    'version-path',
    'version-key',
    'compare',
    'for',
    'kind',
    'tier',
    'select',
    'severity',
    'top',
    'app',
    'mode',
    'mode-prod',
    'mode-side',
    'ntfy',
    'webhook',
    'web-url',
])
const BOOLEAN_FLAGS = new Set([
    'json',
    'help',
    'version',
    'yes',
    'print',
    'systemd',
    'dry-run',
    'live',
    'plan',
    'next',
    'pending',
    'all',
    'data',
    'verbose',
    'no-open',
    'page-only',
])

const SWITCH_VALUE = /^(true|false|yes|no|on|off)$/i

export function evidenceLines(detector: string, evidence: Json): string[] {
    if (typeof evidence !== 'object' || evidence === null) return []
    if (Array.isArray(evidence)) return []
    const { severityRules, advisories, allowLine, packages, gates } = evidence
    const lines = ['', 'evidence:']
    for (const row of evidenceRows(detector, evidence, ['gates']))
        lines.push(`  ${row.label}: ${row.value}`)
    if (typeof allowLine === 'string')
        lines.push(
            '',
            `not a secret? add this line under [security] in .maintain.toml: ${allowLine}`,
        )
    if (Array.isArray(gates)) {
        lines.push('', 'gates:')
        for (const item of gates) {
            const g = item as Record<string, Json>
            lines.push(
                `  ${g.ok ? 'passed' : 'failed'}: ${String(g.name)}, ${String(g.detail)}`,
            )
        }
    }
    if (Array.isArray(severityRules)) {
        lines.push('', 'severity rules:')
        for (const rule of severityRules) lines.push(`  ${String(rule)}`)
    }
    if (Array.isArray(packages)) {
        lines.push('', 'packages:')
        for (const item of packages) {
            if (
                typeof item !== 'object'
                || item === null
                || Array.isArray(item)
            )
                continue
            const p = item as Record<string, Json>
            if (!Array.isArray(p.advisories)) {
                const move =
                    p.current !== undefined && p.target !== undefined ?
                        `${String(p.current)} to ${String(p.target)}`
                    :   ''
                lines.push(`  ${String(p.name)} ${move}`.trimEnd())
                continue
            }
            const how =
                p.direct === true ? 'direct'
                : p.direct === false && Array.isArray(p.path) ?
                    `brought in by ${p.path.join(' > ')}`
                :   'path unknown'
            lines.push(
                `  ${String(p.name)} ${String(p.installed)}: ${String(p.severity)} (${String(p.rule)}), ${String(p.scope)}, ${how}`,
                `    ${p.fixedIn ? `fixed by updating to ${String(p.fixedIn)}` : 'not fixable by an update'}${p.why ? `: ${String(p.why)}` : ''}`,
            )
            for (const advisory of p.advisories as Record<string, Json>[]) {
                const aliases =
                    Array.isArray(advisory.aliases) ?
                        advisory.aliases.join(', ')
                    :   ''
                lines.push(
                    `    ${String(advisory.id)}${aliases ? ` (${aliases})` : ''}: ${String(advisory.summary)}`,
                    `      CVSS ${advisory.cvss ?? 'unknown'}, fixed in ${advisory.fixed ?? 'no release'}, ${String(advisory.severity)} by ${String(advisory.rule)}`,
                )
            }
        }
    }
    if (Array.isArray(advisories)) {
        lines.push('', 'advisories:')
        for (const item of advisories) {
            if (
                typeof item !== 'object'
                || item === null
                || Array.isArray(item)
            )
                continue
            const a = item as Record<string, Json>
            const aliases = Array.isArray(a.aliases) ? a.aliases.join(', ') : ''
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
    const paths: string[] = []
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
            if (BOOLEAN_FLAGS.has(name)) {
                if (
                    inline !== undefined
                    || SWITCH_VALUE.test(argv[i + 1] ?? '')
                )
                    throw new UsageError(`--${name} takes no value`)
                flags.set(name, true)
            } else if (VALUE_FLAGS.has(name)) {
                const value = inline ?? argv[++i]
                if (value === undefined || value.startsWith('--'))
                    throw new UsageError(`--${name} needs a value`)
                if (name === 'path') paths.push(value)
                else flags.set(name, value)
            } else throw new UsageError(`unknown option --${name}`)
        } else args.push(arg)
    }
    return { args, flags, paths }
}

function flag(parsed: Parsed, name: string): string | undefined {
    const value = parsed.flags.get(name)
    return typeof value === 'string' ? value : undefined
}

function reasonFlag(parsed: Parsed): string | undefined {
    const value = flag(parsed, 'reason')?.trim()
    if (value && value.length > 500)
        throw new UsageError('--reason is 500 characters at most')
    return value || undefined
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

function offNotes(disabled: Disabled): string[] {
    return [
        ...disabled.watchers.map((w) => `${w} off`),
        ...disabled.detectors.map((d) => `${d} off`),
    ]
}

function findingRows(
    style: Style,
    findings: FindingSummary[],
    label: (id: string) => string,
): string {
    if (findings.length === 0) return 'no findings'
    return table(
        findings.map((f) => [
            f.id.slice(0, 8),
            severityPaint(style, f.severity, f.severity),
            f.state,
            label(f.appId),
            f.detector,
            f.title,
        ]),
        stripAnsi,
        [3, 4, 5],
    )
}

async function initialised(
    io: CliIo,
    asked: Parameters<typeof modeOf>[3],
): Promise<boolean> {
    const home = homeDir(io.env)
    if (!existsSync(join(home, 'maintain.db'))) return false
    const mode = await modeOf(io, configDirOf(io.env), 'today', asked)
    if (mode !== 'live') for (const signal of STOPS) process.once(signal, stop)
    const copy = mode === 'live' ? null : throwaway(home)
    try {
        const db = copy ? openDb(copy.file) : openHome(home)
        try {
            return listApps(db).length > 0
        } finally {
            db.close()
        }
    } finally {
        copy?.remove()
        for (const signal of STOPS) process.off(signal, stop)
    }
}

const dryRunLine = (asked: boolean): string =>
    `This is a dry run, so nothing is changed. ${asked ? 'Put --live in place of --dry-run' : 'Add --live'} to do it for real.\n`

export async function runCli(argv: string[], given: CliIo): Promise<number> {
    let io = given
    let copy: Throwaway | null = null
    // A dry run answers this in place of a command's own words, which tell of things done.
    let answer = ''
    const style: Style = { color: io.color }
    setTableWidth(io.columns ?? (Number(io.env.COLUMNS) || 80))
    try {
        const parsed = parse(argv)
        if (parsed.flags.has('version')) {
            io.out(`${io.version}\n`)
            return 0
        }
        const [first, ...rest] = parsed.args
        const command =
            first ?? ((await initialised(io, parsed)) ? 'today' : undefined)
        if (command === 'version') {
            io.out(`${io.version}\n`)
            return 0
        }
        const helpFor = command === 'help' ? rest[0] : first
        if (
            parsed.flags.has('help')
            || command === undefined
            || command === 'help'
        ) {
            if (helpFor !== undefined && helpFor !== 'help') {
                const text = COMMAND_HELP[helpFor]
                if (!text)
                    throw new UsageError(
                        `unknown command "${helpFor}": see \`maintain --help\``,
                    )
                io.out(`${text}\n`)
            } else io.out(HELP)
            return 0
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
        const stray =
            TAKES_NO_WORD.has(command) ?
                rest[0]
            :   rest.find((word) => word === 'dry-run')
        if (stray !== undefined)
            throw new UsageError(
                BOOLEAN_FLAGS.has(stray) || VALUE_FLAGS.has(stray) ?
                    `${stray} is written --${stray}`
                :   `${command} takes no "${stray}": see \`${BRAND} ${command} --help\``,
            )
        const mode = await modeOf(io, configDirectory, command, parsed)
        if (mode === 'dry') io = { ...io, ctx: dryCtx(io.ctx) }
        if (mode === 'look') io = { ...io, ctx: lookCtx(io.ctx) }
        if (mode === 'dry' && !PROGRAM.has(command)) {
            ;(json ? io.err : io.out)(dryRunLine(parsed.flags.has('dry-run')))
            if (json) answer = `${JSON.stringify({ dryRun: true })}\n`
            io = { ...io, out: () => {}, ask: undefined, confirm: undefined }
        }
        // A signal would end the process with the copy still there.
        if (mode !== 'live')
            for (const signal of STOPS) process.once(signal, stop)
        if (mode !== 'live') copy = throwaway(home)
        const db = copy ? openDb(copy.file) : openHome(home)
        const env: QueryEnv = {
            db,
            ctx: io.ctx,
            configDir: configDirectory,
            version: io.version,
            home,
        }
        const now = (): Date => io.ctx.now()
        const appNames = new Map(listApps(db).map((a) => [a.id, a.name]))
        const label = (id: string): string => appNames.get(id) ?? id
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
                        :   tierTable(
                                ['APP', 'MODE', 'TIER'],
                                apps.map((a) => ({
                                    cells: [
                                        a.name,
                                        a.mode ?? 'not chosen',
                                        a.tier,
                                    ],
                                    name: a.name,
                                    tier: a.tier,
                                    why: a.tierReasons,
                                })),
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
                    dropSettings(home, app.id)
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
                        need: 'now',
                        detectors: DETECTORS,
                        watchers: watcher ? [watcher as Watcher] : undefined,
                        home,
                    })
                    print({ runs }, () => {
                        if (runs.length === 0) return 'nothing to scan'
                        if (parsed.flags.has('verbose'))
                            return table(
                                runs.map((r) => [
                                    label(r.appId),
                                    r.detector,
                                    r.skipped ? `skipped: ${r.skipped}`
                                    : r.ok ? `${r.found} found`
                                    : paint(
                                            style,
                                            'red',
                                            `failed: ${plainReason(r.error)}`,
                                        )
                                        + (r.error?.includes('\n') ?
                                            `\n${r.error.split('\n').slice(1).join('\n')}`
                                        :   ''),
                                ]),
                                stripAnsi,
                            )
                        return scanSummary(runs)
                    })
                    return runs.length > 0 && runs.every((r) => !r.ok) ? 1 : 0
                }
                case 'status': {
                    const status = await getStatus(env)
                    if (parsed.args[0]) {
                        const only = requireApp(db, parsed.args[0]).id
                        status.apps = status.apps.filter((a) => a.id === only)
                    }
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
                                        'MODE',
                                        'TIER',
                                        'CRIT',
                                        'HIGH',
                                        'MED',
                                        'LOW',
                                        'INFO',
                                        'LAST SCAN',
                                        '',
                                    ],
                                    ...status.apps.map((a) => [
                                        a.name,
                                        a.mode ?? 'not chosen',
                                        a.tier,
                                        String(a.openFindings.critical),
                                        String(a.openFindings.high),
                                        String(a.openFindings.medium),
                                        String(a.openFindings.low),
                                        String(a.openFindings.info),
                                        ago(a.lastScan, now()),
                                        [
                                            a.paused ? 'paused' : '',
                                            a.configError ? 'config error' : '',
                                            (
                                                a.tier === 'prod'
                                                && !a.prodWatched
                                            ) ?
                                                'unwatched'
                                            :   '',
                                            ...offNotes(a.disabled),
                                        ]
                                            .filter(Boolean)
                                            .join(', '),
                                    ]),
                                ]),
                        )
                        const globalOff = offNotes(status.disabled)
                        if (globalOff.length > 0)
                            lines.push(
                                `switched off for every app: ${globalOff.join(', ')}`,
                            )
                        for (const a of status.apps)
                            if (a.configError)
                                lines.push(
                                    paint(
                                        style,
                                        'red',
                                        `${a.id}: ${a.configError}`,
                                    ),
                                )
                        return lines.join('\n')
                    })
                    return 0
                }
                case 'findings': {
                    const filters: FindingFilters = {}
                    const appName = parsed.args[0] ?? flag(parsed, 'app')
                    if (appName) filters.app = requireApp(db, appName).id
                    const state = flag(parsed, 'state')
                    if (state) filters.state = state as FindingFilters['state']
                    const watcher = flag(parsed, 'watcher')
                    if (watcher) filters.watcher = watcher as Watcher
                    const severity = flag(parsed, 'severity')
                    if (severity) {
                        if (!SEVERITIES.includes(severity as Severity))
                            throw new UsageError(
                                `unknown severity "${severity}" (${SEVERITIES.join(', ')})`,
                            )
                        filters.severity = severity as Severity
                    }
                    const top = flag(parsed, 'top')
                    if (
                        top
                        && !(Number.isInteger(Number(top)) && Number(top) > 0)
                    )
                        throw new UsageError(
                            '--top must be a whole number above 0',
                        )
                    const findings = rankedFindings(db, filters)
                        .map((r) => r.finding)
                        .slice(0, top ? Number(top) : undefined)
                    print({ findings }, () =>
                        findingRows(style, findings, label),
                    )
                    return 0
                }
                case 'today': {
                    const items = rankedFindings(db, {})
                    const causes = todayLines(causesOf(items))
                    print(
                        {
                            today: causes,
                            counts: countsLine(items.map((i) => i.finding)),
                        },
                        () => todayText(style, items, label),
                    )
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
                                ...(detail.hold ?
                                    [['held', 'no retry without a fix intent']]
                                :   []),
                                ...(detail.intentReason ?
                                    [['intent reason', detail.intentReason]]
                                :   []),
                                ...(detail.dismissReason ?
                                    [['reason', detail.dismissReason]]
                                :   []),
                                ['first seen', detail.firstSeen],
                                ['last seen', detail.lastSeen],
                            ]),
                            '',
                            detail.detail,
                            ...evidenceLines(detail.detector, detail.evidence),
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
                                        `${a.proofs.filter((p) => p.ok).length}/${plural(a.proofs.length, 'proof')}`,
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
                                    eventReason(e.detail),
                                ]),
                            ),
                        )
                        return wrap(lines.join('\n'))
                    })
                    return 0
                }
                case 'dismiss':
                case 'reopen': {
                    const finding = resolveFindingId(
                        db,
                        need(parsed, 'a finding id')[0] as string,
                    )
                    const lapse =
                        command === 'dismiss' ?
                            expiryFrom(flag(parsed, 'for'), now())
                        :   null
                    const reason = reasonFlag(parsed)
                    if (
                        command === 'dismiss'
                        && finding.state === 'fixing'
                        && isLocked(`${home}/work/${finding.appId}.lock`)
                    ) {
                        stopWork(db, finding.id, now(), {
                            reason,
                            ...(lapse ? { until: lapse } : {}),
                        })
                        print(
                            { finding, stopping: true },
                            () =>
                                `${finding.id.slice(0, 8)} is being worked on: it stops at the next step, and is then dismissed`,
                        )
                        return 0
                    }
                    const updated = transition(
                        db,
                        finding.id,
                        command === 'dismiss' ? 'dismissed' : 'open',
                        {
                            actor: 'user',
                            now: now(),
                            ...(lapse ? { until: lapse } : {}),
                            reason,
                        },
                    )
                    print(
                        { finding: updated },
                        () =>
                            `${updated.id.slice(0, 8)} is now ${updated.state}`,
                    )
                    return 0
                }
                case 'attempts': {
                    const finding = resolveFindingId(
                        db,
                        need(parsed, 'a finding id')[0] as string,
                    )
                    const attempts = listAttempts(db, finding.id)
                    print({ attempts }, () =>
                        attempts.length === 0 ?
                            'no attempts'
                        :   attempts
                                .map((a) =>
                                    [
                                        `#${a.n} ${a.how} ${a.outcome ?? 'running'}${a.costUsd ? ` ${a.costUsd.toFixed(2)} $` : ''}`,
                                        ...a.proofs.map(
                                            (p) =>
                                                `  ${
                                                    p.level === 'not-run' ?
                                                        'not run'
                                                    : p.level === 'amber' ?
                                                        'AMBER'
                                                    : p.ok ? 'pass'
                                                    : 'FAIL'
                                                } ${p.name}: ${p.detail.split('\n')[0]}`,
                                        ),
                                        ...(a.error ?
                                            [
                                                `  ${a.outcome === 'proposed' || a.outcome === 'merged' ? 'note' : 'error'}: ${a.error}`,
                                            ]
                                        :   []),
                                        ...(a.prUrl ? [`  ${a.prUrl}`] : []),
                                    ].join('\n'),
                                )
                                .join('\n\n'),
                    )
                    return 0
                }
                case 'approve':
                case 'reject':
                case 'undo':
                case 'fix': {
                    const fixEnv: FixEnv = {
                        db,
                        ctx: io.ctx,
                        home,
                        configDir: configDirectory,
                        detectors: DETECTORS,
                        claudeBin: io.env.MAINTAIN_CLAUDE_BIN,
                    }
                    if (command === 'fix' && parsed.flags.has('pending')) {
                        if (parsed.flags.has('dry-run')) {
                            const plans: Awaited<ReturnType<typeof planFix>>[] =
                                []
                            for (const id of nextCandidates(db))
                                plans.push(await planFix(fixEnv, id, false))
                            print({ plans }, () =>
                                plans.length === 0 ?
                                    'nothing to do'
                                :   plans.map(planText).join('\n\n'),
                            )
                            return 0
                        }
                        const result = await processQueue(io.ctx, fixEnv)
                        print(result, () => queueText(result))
                        return 0
                    }
                    const dry = parsed.flags.has('dry-run')
                    let id = parsed.args[0]
                    if (command === 'fix' && parsed.flags.has('next')) {
                        id = nextCandidates(db)[0]
                        if (!id) {
                            print({ attempt: null }, () => 'nothing to fix')
                            return 0
                        }
                    }
                    if (!id) throw new UsageError('missing a finding id')
                    const finding = resolveFindingId(db, id)
                    if (command === 'fix' && dry) {
                        const plan = await planFix(fixEnv, finding.id, true)
                        print({ plan }, () => planText(plan))
                        return 0
                    }
                    if (command === 'reject' && sendingOf(db, finding.id))
                        throw new UserError(TOO_LATE)
                    setIntent(db, finding.id, command as Intent, {
                        actor: 'user',
                        now: now(),
                        reason: flag(parsed, 'reason'),
                    })
                    const result = await processIntent(fixEnv, finding.id)
                    print({ result }, () =>
                        intentText(finding.id, command, result),
                    )
                    return io.ctx.dry ? 0 : intentExit(command, result)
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
                                    actorLabel(e),
                                    eventLabel(e),
                                    e.findingId?.slice(0, 8)
                                        ?? ((
                                            typeof e.detail === 'object'
                                            && e.detail !== null
                                            && 'text' in e.detail
                                        ) ?
                                            String(e.detail.text)
                                        :   ''),
                                ]),
                            ),
                    )
                    return 0
                }
                case 'run': {
                    await lowerPriority(io.ctx)
                    const tick: TickEnv = {
                        db,
                        ctx: io.ctx,
                        home,
                        configDir: configDirectory,
                        detectors: DETECTORS,
                        stop: () => false,
                        load: () => io.ctx.load(),
                    }
                    if (readLock(daemonLockPath(home)).state !== 'held')
                        recoverInterrupted(fixEnvOf(tick))
                    const report = await runTick(tick)
                    const lines = describeTick(report)
                    print({ report }, () =>
                        lines.length > 0 ? lines.join('\n') : 'nothing to do',
                    )
                    return (
                            report.status === 'ran'
                                && report.phases.some((p) => p.error)
                        ) ?
                            1
                        :   0
                }
                case 'due': {
                    const { rows } = await dueRows(
                        db,
                        io.ctx,
                        configDirectory,
                        DETECTORS,
                    )
                    const jobRows = await jobDueRows(
                        db,
                        io.ctx,
                        configDirectory,
                    )
                    print({ due: rows, jobs: jobRows }, () =>
                        rows.length === 0 && jobRows.length === 0 ?
                            'nothing to schedule: `maintain add <path>`'
                        :   table(
                                [
                                    [
                                        'APP',
                                        'WATCHER',
                                        'LAST RUN',
                                        'NEXT RUN',
                                        'WHY',
                                    ],
                                    ...rows.map((r) => [
                                        label(r.appId),
                                        r.watcher,
                                        ago(r.lastRun, now()),
                                        r.due ? 'now' : until(r.nextRun, now()),
                                        `${r.reason}: ${r.detail}`,
                                    ]),
                                    ...jobRows.map((r) => [
                                        label(r.appId),
                                        `job ${r.job}`,
                                        ago(r.lastRun, now()),
                                        r.due ? 'now' : until(r.nextRun, now()),
                                        r.why,
                                    ]),
                                ],
                                undefined,
                                [4],
                            ),
                    )
                    return 0
                }
                case 'review': {
                    const app = requireApp(
                        db,
                        need(parsed, 'an app', 1)[0] as string,
                    )
                    const wanted = flag(parsed, 'kind')
                    if (wanted && !REVIEW_KINDS.includes(wanted as ReviewKind))
                        throw new UsageError(
                            `--kind is one of ${REVIEW_KINDS.join(', ')}`,
                        )
                    const ofJob = kindsFor(app.focus)
                    const kinds =
                        wanted ? [wanted as ReviewKind]
                        : ofJob.length ? ofJob
                        : (['security', 'health', 'ideas'] as const)
                    const reviewEnv: FixEnv = {
                        db,
                        ctx: io.ctx,
                        home,
                        configDir: configDirectory,
                        detectors: DETECTORS,
                        claudeBin: io.env.MAINTAIN_CLAUDE_BIN,
                    }
                    const dry = parsed.flags.has('dry-run')
                    const outcomes: (Awaited<ReturnType<typeof runReview>> & {
                        kind: ReviewKind
                    })[] = []
                    for (const kind of kinds) {
                        const outcome = await runReview(reviewEnv, app, kind, {
                            dryRun: dry,
                            manual: true,
                        })
                        outcomes.push({ kind, ...outcome })
                        if (
                            outcome.status === 'limited'
                            || (outcome.status === 'refused' && !dry)
                        )
                            break
                    }
                    print({ app: app.id, reviews: outcomes }, () =>
                        outcomes
                            .map((o, i) =>
                                o.status === 'dry' ?
                                    `${i === 0 ? `# Dossier (${o.dossier?.length} characters)\n\n${o.dossier}\n\n` : ''}# Prompt: ${o.kind}\n\n${o.prompt}`
                                :   `${o.kind}: ${o.status}${o.reason ? ` (${o.reason})` : ''}, ${o.kept} kept, ${o.dropped} dropped${
                                        Object.keys(o.drops).length ?
                                            ` [${Object.entries(o.drops)
                                                .map(([k, v]) => `${k} ${v}`)
                                                .join(', ')}]`
                                        :   ''
                                    }, ${o.costUsd.toFixed(2)} $`,
                            )
                            .join('\n\n'),
                    )
                    return (
                            outcomes.some(
                                (o) =>
                                    o.status === 'failed'
                                    || o.status === 'refused',
                            )
                        ) ?
                            1
                        :   0
                }
                case 'jobs':
                    return await jobsCommand({
                        db,
                        ctx: io.ctx,
                        // A plan is read from a clean copy of the app, thrown away after.
                        ...(mode === 'look' && copy ?
                            { home: copy.dir, copiesFrom: home }
                        :   { home }),
                        configDir: configDirectory,
                        claudeBin: io.env.MAINTAIN_CLAUDE_BIN,
                        args: parsed.args,
                        dryRun: parsed.flags.has('dry-run'),
                        print,
                    })
                case 'reviews': {
                    const app =
                        parsed.args[0] ? requireApp(db, parsed.args[0]) : null
                    const rows = listReviews(db, app?.id, 100)
                    const global = await loadGlobalSettings(
                        io.ctx,
                        configDirectory,
                    )
                    const spent = spentThisMonth(db, now())
                    if (parsed.flags.has('plan')) {
                        const plans = []
                        for (const candidate of listApps(db))
                            if (!app || candidate.id === app.id)
                                plans.push(
                                    reviewPlan(
                                        db,
                                        await planApp(
                                            io.ctx,
                                            candidate,
                                            configDirectory,
                                            global,
                                            DETECTORS,
                                        ),
                                        now(),
                                    ),
                                )
                        const next = planNext(
                            db,
                            plans,
                            now(),
                            global.review.maxPerDay,
                        )
                        print({ plan: next }, () =>
                            next.length === 0 ?
                                'no review is planned'
                            :   table([
                                    ['APP', 'KIND', 'PLANNED'],
                                    ...next.map((r) => [
                                        r.appId,
                                        r.kind,
                                        r.date.slice(0, 10),
                                    ]),
                                ]),
                        )
                        return 0
                    }
                    print(
                        {
                            reviews: rows,
                            spentThisMonth: spent,
                            monthlyBudget: global.review.budgetUsdPerMonth,
                        },
                        () =>
                            [
                                rows.length === 0 ?
                                    'no reviews yet'
                                :   table([
                                        [
                                            'ID',
                                            'APP',
                                            'KIND',
                                            'WHEN',
                                            'STATUS',
                                            'KEPT',
                                            'DROPPED',
                                            'COST',
                                            'TIME',
                                            'MODEL',
                                            'PROMPT',
                                        ],
                                        ...rows.map((r) => [
                                            String(r.id),
                                            label(r.appId),
                                            r.kind,
                                            ago(r.startedAt, now()),
                                            r.status,
                                            String(r.kept),
                                            String(r.dropped),
                                            `${r.costUsd.toFixed(2)} $`,
                                            r.durationMs === null ?
                                                ''
                                            :   `${Math.round(r.durationMs / 1000)} s`,
                                            r.model ?? '',
                                            `v${r.promptVersion} ${(r.promptHash ?? '').slice(0, 8)}`,
                                        ]),
                                    ]),
                                `spent this month: ${spent.toFixed(2)} $ of ${global.review.budgetUsdPerMonth} $`,
                            ].join('\n'),
                    )
                    return 0
                }
                case 'install': {
                    if (!parsed.flags.has('systemd'))
                        throw new UsageError('install needs --systemd')
                    const { file, commands } = writeUnit(
                        io,
                        flag(parsed, 'dir'),
                    )
                    print({ file, commands }, () =>
                        [
                            `wrote ${file}`,
                            'to start it now and at every login, run:',
                            ...commands.map((c) => `  ${c}`),
                        ].join('\n'),
                    )
                    return 0
                }
                case 'discover': {
                    const dirs = need(parsed, 'a directory')
                    const depth = Number(flag(parsed, 'depth') ?? 2)
                    if (!Number.isInteger(depth) || depth < 0)
                        throw new UsageError('--depth must be a whole number')
                    const found = await discover(db, io.ctx, dirs, depth)
                    const text = (): string => {
                        const lines: string[] = []
                        const active = found.candidates.filter(
                            (c) => c.tier !== 'archived',
                        )
                        if (found.candidates.length === 0)
                            lines.push('no new repositories found')
                        else if (active.length > 0)
                            lines.push(
                                tierTable(
                                    [
                                        'NAME',
                                        'STACKS',
                                        'REMOTE',
                                        'LAST COMMIT',
                                        'TIER',
                                    ],
                                    active.map((c) => ({
                                        cells: [
                                            c.name,
                                            c.stacks.join(',') || '-',
                                            c.remote ?? '-',
                                            c.lastCommit ?
                                                ago(c.lastCommit, now())
                                            :   'never',
                                            c.tier,
                                        ],
                                        name: c.name,
                                        tier: c.tier,
                                        why: c.tierReasons,
                                    })),
                                ),
                            )
                        lines.push(
                            ...archivedLines(
                                found.candidates
                                    .filter((c) => c.tier === 'archived')
                                    .map((c) => ({
                                        name: c.name,
                                        path: c.path,
                                        why: c.tierReasons,
                                    })),
                            ),
                        )
                        if (found.alreadyAdded.length > 0)
                            lines.push(
                                `${found.alreadyAdded.length} already added`,
                            )
                        if (found.skipped.length > 0)
                            lines.push(
                                `skipped ${found.skipped.length} (${[...new Set(found.skipped.map((s) => s.why))].join(', ')})`,
                            )
                        return lines.join('\n')
                    }
                    if (found.candidates.length === 0) {
                        print({ ...found, added: [] }, text)
                        return 0
                    }
                    const yes =
                        parsed.flags.has('yes')
                        || (!json
                            && io.confirm !== undefined
                            && (io.out(`${text()}\n`),
                            await io.confirm(
                                `Add ${plural(found.candidates.length, 'repository', 'repositories')}?`,
                            )))
                    if (!yes) {
                        if (!io.confirm || json)
                            print(
                                { ...found, added: [] },
                                () =>
                                    `${text()}\nnothing added: run again with --yes to add them`,
                            )
                        return 0
                    }
                    const added: string[] = []
                    for (const candidate of found.candidates) {
                        const { app } = await addApp(db, io.ctx, candidate.path)
                        if (candidate.tier !== app.tier)
                            setTier(db, io.ctx, app, candidate.tier)
                        added.push(app.id)
                    }
                    print(
                        { ...found, added },
                        () => `added ${added.length}: ${added.join(', ')}`,
                    )
                    return 0
                }
                case 'mode': {
                    const last = parsed.args.at(-1)
                    if (!MODES.includes(last as Mode))
                        throw new UsageError(
                            `the last argument must be a mode: ${MODES.join(', ')}`,
                        )
                    const names = parsed.args.slice(0, -1)
                    const tierFlag = flag(parsed, 'tier')
                    if (tierFlag && !TIERS.includes(tierFlag as Tier))
                        throw new UsageError(
                            `unknown tier "${tierFlag}" (${TIERS.join(', ')})`,
                        )
                    let targets: App[]
                    if (parsed.flags.has('all')) targets = listApps(db)
                    else if (tierFlag) {
                        targets = []
                        for (const app of listApps(db)) {
                            const resolved = await resolvePolicy(
                                io.ctx,
                                app,
                                configDirectory,
                            )
                            if (resolved.tier === tierFlag) targets.push(app)
                        }
                    } else if (names.length > 0)
                        targets = names.map((name) => requireApp(db, name))
                    else
                        throw new UsageError(
                            'name the apps, or use --all or --tier <tier>',
                        )
                    for (const app of targets)
                        setMode(db, io.ctx, app, last as Mode)
                    print({ mode: last, apps: targets.map((a) => a.id) }, () =>
                        targets.length === 0 ?
                            'no app matches'
                        :   `${targets.length} app${targets.length === 1 ? '' : 's'} set to ${last}: ${targets.map((a) => a.id).join(', ')}`,
                    )
                    return 0
                }
                case 'init': {
                    const depth = Number(flag(parsed, 'depth') ?? 2)
                    if (!Number.isInteger(depth) || depth < 0)
                        throw new UsageError('--depth must be a whole number')
                    await runInit(
                        io,
                        env,
                        {
                            dirs: parsed.args,
                            depth,
                            yes: parsed.flags.has('yes'),
                            select: flag(parsed, 'select'),
                            modeProd: flag(parsed, 'mode-prod'),
                            modeSide: flag(parsed, 'mode-side'),
                            appModes: flag(parsed, 'mode'),
                            ntfy: flag(parsed, 'ntfy'),
                            webhook: flag(parsed, 'webhook'),
                            webUrl: flag(parsed, 'web-url'),
                            unitDir: flag(parsed, 'dir'),
                            systemd: parsed.flags.has('systemd'),
                        },
                        {
                            db,
                            ctx: io.ctx,
                            home,
                            configDir: configDirectory,
                            detectors: DETECTORS,
                        },
                    )
                    return 0
                }
                case 'uninstall': {
                    const result = await removeUnit(io, flag(parsed, 'dir'))
                    const lines = [
                        result.removed ?
                            `removed ${result.file}${result.stopped ? ' and stopped the service' : ''}`
                        :   `no service unit at ${result.file}`,
                    ]
                    if (parsed.flags.has('data')) {
                        const yes =
                            parsed.flags.has('yes')
                            || (io.confirm !== undefined
                                && (await io.confirm(
                                    `Delete ${home}, with the database and the log of everything the tool did?`,
                                )))
                        if (yes) {
                            db.close()
                            discard(home)
                            lines.push(`deleted ${home}`)
                        } else
                            lines.push(
                                `kept ${home}: add --yes to delete it without asking`,
                            )
                    } else
                        lines.push(
                            `kept ${home} (add --data to delete it); your repositories were never touched`,
                        )
                    print({ ...result, data: parsed.flags.has('data') }, () =>
                        lines.join('\n'),
                    )
                    return 0
                }
                case 'tier': {
                    const [name, tier] = need(parsed, 'an app and a tier', 2)
                    if (!TIERS.includes(tier as Tier))
                        throw new UsageError(
                            `unknown tier "${tier}" (${TIERS.join(', ')})`,
                        )
                    const app = setTier(
                        db,
                        io.ctx,
                        requireApp(db, name as string),
                        tier as Tier,
                    )
                    print(
                        { app: app.id, tier },
                        () => `${app.id} is now ${tier}`,
                    )
                    return 0
                }
                case 'prod': {
                    const [sub, name, url] = need(
                        parsed,
                        'add, list, remove or check',
                    )
                    const flags: ProdFlags = {
                        paths: parsed.paths,
                        expect: flag(parsed, 'expect'),
                        versionPath: flag(parsed, 'version-path'),
                        versionKey: flag(parsed, 'version-key'),
                        compare: flag(parsed, 'compare'),
                        yes: parsed.flags.has('yes'),
                    }
                    const loaded = await loadProdGlobal(io.ctx, configDirectory)
                    if (sub === 'list') {
                        const apps = await listProd(io.ctx, configDirectory)
                        print({ apps }, () =>
                            apps.length === 0 ?
                                'no app is watched in production: `maintain prod add <app> <url>`'
                            :   table(
                                    apps.map((a) => [
                                        a.app,
                                        (a.urls ?? []).join(' '),
                                        (a.paths ?? ['/']).join(' '),
                                        a.version ?
                                            `${a.version.key} (${a.version.compare})`
                                        :   '',
                                    ]),
                                ),
                        )
                        return 0
                    }
                    if (sub === 'discover') {
                        const proposals: Proposal[] = []
                        const taken = new Set(
                            Object.keys(loaded.prod?.apps ?? {}),
                        )
                        for (const candidate of listApps(db)) {
                            if (taken.has(candidate.id)) continue
                            const homepage = await homepageOf(io.ctx, candidate)
                            if (homepage)
                                proposals.push(
                                    await propose(
                                        {
                                            ...io.ctx,
                                            fetch: publicFetch(io.ctx),
                                        },
                                        candidate,
                                        homepage,
                                    ),
                                )
                        }
                        const accepted: string[] = []
                        let text = loaded.text
                        for (const proposal of proposals) {
                            const yes =
                                flags.yes
                                || (!json
                                    && io.confirm !== undefined
                                    && (await io.confirm(
                                        `Watch ${proposal.app} at ${describeProposal(proposal)}?`,
                                    )))
                            if (!yes) continue
                            text = writeGlobal(
                                configDirectory,
                                loaded.file,
                                text,
                                proposal.app,
                                proposalConfig(proposal),
                            )
                            accepted.push(proposal.app)
                        }
                        print({ proposals, accepted }, () =>
                            proposals.length === 0 ?
                                'no unwatched app has a homepage to propose'
                            :   [
                                    table(
                                        proposals.map((p) => [
                                            p.app,
                                            p.url,
                                            p.version ?
                                                `${p.version.path} (${p.version.compare === 'sha' ? 'commit' : 'package'})`
                                            :   'no version endpoint',
                                            accepted.includes(p.app) ? 'watched'
                                            :   '',
                                        ]),
                                    ),
                                    accepted.length < proposals.length ?
                                        'run with --yes to watch them all, or `maintain prod add <app>` for one'
                                    :   '',
                                ]
                                    .filter(Boolean)
                                    .join('\n'),
                        )
                        return 0
                    }
                    if (!['add', 'remove', 'check'].includes(sub as string))
                        throw new UsageError(
                            `unknown prod command "${sub}": add, list, remove, check, discover`,
                        )
                    if (name === undefined)
                        throw new UsageError('missing an app')
                    const app = requireApp(db, name)
                    if (sub === 'check') {
                        const report = await checkProd(
                            io.ctx,
                            app,
                            configDirectory,
                        )
                        print(report, () => reportText(report))
                        return report.checks.some((c) => !c.ok && !c.skipped) ?
                                1
                            :   0
                    }
                    if (sub === 'remove') {
                        const had = loaded.prod?.apps[app.id] !== undefined
                        if (had)
                            writeGlobal(
                                configDirectory,
                                loaded.file,
                                loaded.text,
                                app.id,
                                null,
                            )
                        const inRepo = /^\s*\[prod\]/m.test(
                            (await io.ctx.readFile(
                                join(app.path, '.maintain.toml'),
                            )) ?? '',
                        )
                        print({ app: app.id, removed: had, inRepo }, () =>
                            [
                                had ?
                                    `${app.id} is no longer watched in production`
                                :   `${app.id} was not in the global config`,
                                inRepo ?
                                    `its .maintain.toml has a [prod] table that the tool ignores: only your own config says what is probed`
                                :   '',
                            ]
                                .filter(Boolean)
                                .join('\n'),
                        )
                        return 0
                    }
                    const typed =
                        url ? (normaliseOrigin(url, true) ?? url) : null
                    let target = typed
                    if (!target) {
                        target = await homepageOf(io.ctx, app)
                        if (!target)
                            throw new UsageError(
                                `no url given and no homepage found for ${app.id}: \`maintain prod add ${app.id} <url>\``,
                            )
                    }
                    const config = configFromFlags([target], flags)
                    const wantsVersion = !config.version
                    const proposal =
                        (
                            wantsVersion
                            && /^https:|^http:\/\/localhost/.test(target)
                        ) ?
                            await propose(
                                typed ?
                                    io.ctx
                                :   { ...io.ctx, fetch: publicFetch(io.ctx) },
                                app,
                                target,
                            )
                        :   null
                    const approve = async (question: string) =>
                        flags.yes
                        || (!json
                            && io.confirm !== undefined
                            && (await io.confirm(question)))
                    if (!typed) {
                        const question = `Watch ${app.id} at ${proposal ? describeProposal(proposal) : target}?`
                        if (!(await approve(question)))
                            throw new UsageError(
                                `${target} is the homepage of ${app.id}: confirm with --yes or give the url`,
                            )
                        if (proposal?.version) config.version = proposal.version
                    } else if (
                        proposal?.version
                        && (await approve(
                            `Also compare versions through ${proposal.version.path} (${proposal.version.compare === 'sha' ? 'commit' : 'package version'})?`,
                        ))
                    )
                        config.version = proposal.version
                    writeGlobal(
                        configDirectory,
                        loaded.file,
                        loaded.text,
                        app.id,
                        config,
                    )
                    print(
                        {
                            app: app.id,
                            config,
                            proposed: proposal?.version ?? null,
                        },
                        () =>
                            [
                                `${app.id} is now watched at ${target}: \`maintain prod check ${app.id}\``,
                                proposal?.version && !config.version ?
                                    `${proposal.version.path} answers with a version: add --version-path ${proposal.version.path} --version-key ${proposal.version.key} --compare ${proposal.version.compare} to use it`
                                :   '',
                            ]
                                .filter(Boolean)
                                .join('\n'),
                    )
                    return 0
                }
                case 'watchers': {
                    const only =
                        parsed.args[0] ?
                            requireApp(db, parsed.args[0])
                        :   undefined
                    const listing = await listWatchers(
                        db,
                        io.ctx,
                        configDirectory,
                        DETECTORS,
                        only,
                    )
                    const jobList = (
                        await listRows({
                            db,
                            ctx: io.ctx,
                            configDir: configDirectory,
                        })
                    ).rows
                    print({ ...listing, jobs: jobList }, () =>
                        [
                            table([
                                [
                                    'WATCHER',
                                    'STATE',
                                    'EVERY',
                                    'LAST RUN',
                                    'OPEN',
                                ],
                                ...listing.watchers.map((w) => [
                                    w.watcher,
                                    w.state,
                                    `${w.everyMinutes}m`,
                                    ago(w.lastRun, now()),
                                    String(w.open),
                                ]),
                            ]),
                            '',
                            table([
                                ['DETECTOR', 'STATE', 'LAST RUN', 'OPEN'],
                                ...listing.detectors.map((d) => [
                                    d.id,
                                    d.state,
                                    ago(d.lastRun, now()),
                                    String(d.open),
                                ]),
                            ]),
                            ...(jobList.length === 0 ?
                                []
                            :   [
                                    '',
                                    table([
                                        ['JOB', 'KIND', 'LAST RUN', 'RESULT'],
                                        ...jobList.map((j) => [
                                            j.name,
                                            j.kind,
                                            ago(j.lastRun, now()),
                                            j.result,
                                        ]),
                                    ]),
                                ]),
                        ].join('\n'),
                    )
                    return 0
                }
                case 'digest': {
                    const settings = await loadGlobalSettings(
                        io.ctx,
                        configDirectory,
                    )
                    if (parsed.flags.has('print')) {
                        const digest = digestFromState(db, settings)
                        print({ digest: digest?.message ?? null }, () =>
                            digest ?
                                `${digest.message.title}\n\n${digest.message.body}`
                            :   'nothing to report',
                        )
                        return 0
                    }
                    if (channelNames(settings.notify).length === 0)
                        throw new UserError(
                            'no channel configured: add [notify.ntfy] or [notify.webhook] to config.toml, or use --print',
                        )
                    const queued = queueDigest(db, settings, now())
                    const env = {
                        db,
                        ctx: io.ctx,
                        home,
                        configDir: configDirectory,
                        detectors: DETECTORS,
                        version: '',
                    }
                    const did = await flushOutbox(
                        db,
                        io.ctx,
                        settings.notify,
                        (item) => reach(env, settings, item),
                    )
                    print({ queued, did }, () =>
                        queued === 'nothing' ? 'nothing to report' : (
                            did.join('\n')
                        ),
                    )
                    return 0
                }
                case 'doctor': {
                    const health = await runDoctor({
                        db,
                        ctx: io.ctx,
                        home,
                        configDir: configDirectory,
                        env: io.env,
                    })
                    print(health, () =>
                        health.checks
                            .map((c) =>
                                [
                                    `${
                                        c.ok ? paint(style, 'green', 'ok  ')
                                        : c.required ?
                                            paint(style, 'red', 'FAIL')
                                        :   paint(style, 'yellow', 'opt ')
                                    } ${c.label}${c.ok || c.required ? '' : ' (optional)'}: ${c.detail}`,
                                    c.ok || !c.fix ?
                                        ''
                                    :   `\n     fix: ${c.fix}`,
                                ].join(''),
                            )
                            .join('\n'),
                    )
                    return health.ok ? 0 : 1
                }
                case 'start':
                case 'serve':
                case 'daemon': {
                    const port = Number(flag(parsed, 'port') ?? PORT)
                    if (!Number.isInteger(port) || port < 0 || port > 65535)
                        throw new UsageError('--port must be 0 to 65535')
                    const interval = Number(
                        flag(parsed, 'interval') ?? INTERVAL_S,
                    )
                    if (!Number.isFinite(interval) || interval <= 0)
                        throw new UsageError(
                            '--interval must be seconds, above 0',
                        )
                    return await startProgram(io, env, {
                        port,
                        host: flag(parsed, 'host') ?? HOST,
                        intervalMs: interval * 1000,
                        open: !parsed.flags.has('no-open'),
                        pageOnly: parsed.flags.has('page-only'),
                        anyPort: !parsed.flags.has('port'),
                        onSignals: () => {
                            for (const signal of STOPS)
                                process.off(signal, stop)
                        },
                    })
                }
            }
            return 0
        } finally {
            // Answers still being written when the program stops need it.
            if (!PROGRAM.has(command)) db.close()
        }
    } catch (error) {
        if (io.ctx.dry && error instanceof DryRefusal) return 0
        const known =
            error instanceof UsageError
            || error instanceof UserError
            || error instanceof ConfigError
        if (argv.includes('--json')) {
            answer = ''
            given.out(
                `${JSON.stringify({ error: error instanceof Error ? error.message : String(error) })}\n`,
            )
            return 1
        }
        if (error instanceof UsageError) {
            io.err(`${BRAND}: ${error.message}\n`)
            return 2
        }
        if (known) {
            io.err(`${BRAND}: ${(error as Error).message}\n`)
            return 1
        }
        const message = error instanceof Error ? error.message : String(error)
        io.err(
            io.env.MAINTAIN_DEBUG === '1' ?
                `${BRAND}: ${error instanceof Error ? (error.stack ?? message) : message}\n`
            :   `${BRAND}: ${message.split('\n')[0]}\nThis was not expected. Run it again with MAINTAIN_DEBUG=1 to see where it happened.\n`,
        )
        return 1
    } finally {
        // What a dry run left unfinished still may not write.
        copy?.remove({ keepHolding: io.ctx.dry })
        for (const signal of STOPS) process.off(signal, stop)
        if (answer) given.out(answer)
    }
}

const PROGRAM = new Set(['start', 'serve', 'daemon'])
const TAKES_NO_WORD = new Set([...PROGRAM, 'run'])
const STOPS = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const
const stop = (signal: (typeof STOPS)[number]): void =>
    process.exit(128 + constants.signals[signal])

const COMMANDS = new Set([
    'add',
    'apps',
    'remove',
    'scan',
    'status',
    'today',
    'findings',
    'show',
    'dismiss',
    'reopen',
    'approve',
    'reject',
    'undo',
    'fix',
    'attempts',
    'pause',
    'resume',
    'log',
    'start',
    'serve',
    'run',
    'due',
    'daemon',
    'install',
    'discover',
    'tier',
    'prod',
    'init',
    'uninstall',
    'mode',
    'watchers',
    'digest',
    'doctor',
    'review',
    'reviews',
    'jobs',
])

function scanSummary(runs: RunSummary[]): string {
    const perApp = new Map<string, { checks: number; found: number }>()
    for (const run of runs) {
        const row = perApp.get(run.appId) ?? { checks: 0, found: 0 }
        if (run.ok && !run.skipped) {
            row.checks++
            row.found += run.found
        }
        perApp.set(run.appId, row)
    }
    const lines = [...perApp].map(
        ([id, row]) =>
            `${id}: ${row.found} finding${row.found === 1 ? '' : 's'} from ${row.checks} check${row.checks === 1 ? '' : 's'}`,
    )
    lines.push(...couldNotRunLines(runs).map((l) => wrap(l)))
    const checks = [...perApp.values()].reduce((n, r) => n + r.checks, 0)
    const found = [...perApp.values()].reduce((n, r) => n + r.found, 0)
    lines.push(
        `${plural(found, 'finding')} from ${plural(checks, 'check')} on ${plural(perApp.size, 'app')}`,
    )
    return lines.join('\n')
}

function planText(plan: Awaited<ReturnType<typeof planFix>>): string {
    return [
        `${plan.findingId.slice(0, 8)}: ${plan.eligible ? 'would run' : `would not run (${plan.reason})`}`,
        `how: ${plan.how}, branch ${plan.branch}`,
        `proof: ${plan.proof.command} (${plan.proof.strength}, ${plan.proof.source}${plan.proof.note ? `: ${plan.proof.note}` : ''})`,
        `result: ${plan.outcome}`,
        ...plan.steps.map((step, i) => `  ${i + 1}. ${step}`),
    ].join('\n')
}

function queueText(result: Awaited<ReturnType<typeof processQueue>>): string {
    const lines = [
        ...result.watched.map(
            (w) => `watch ${w.findingId.slice(0, 8)}: ${w.outcome}`,
        ),
        ...result.intents.map(
            (i) =>
                `${i.intent} ${i.findingId.slice(0, 8)}: ${i.status}${i.reason ? `: ${i.reason}` : ''}`,
        ),
        ...result.attempts.map(
            (a) =>
                `fix ${a.findingId.slice(0, 8)}: ${a.status}${a.reason ? `: ${a.reason}` : ''}`,
        ),
    ]
    if (result.parkedUntil)
        lines.push(`agent queue parked until ${result.parkedUntil}`)
    return lines.length === 0 ? 'nothing to do' : lines.join('\n')
}

function eventReason(detail: unknown): string {
    const text =
        detail && typeof detail === 'object' ?
            (detail as { reason?: unknown }).reason
        :   null
    return typeof text === 'string' ? `reason: ${text}` : ''
}
