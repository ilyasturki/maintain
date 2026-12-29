import { BRAND } from '../core/brand.ts'
import type { QueryEnv } from '../api/queries.ts'
import { writeConfigKeys } from '../core/config-write.ts'
import { UsageError } from '../core/errors.ts'
import { listFindings } from '../api/queries.ts'
import { resolvePolicy } from '../core/policy.ts'
import {
    type App,
    addApp,
    findApp,
    listApps,
    setMode,
    setTier,
} from '../core/registry.ts'
import { scan } from '../core/scan.ts'
import { MODES, type Mode, TIERS, type Tier } from '../core/types.ts'
import { discover } from '../daemon/discover.ts'
import { runDoctor } from '../daemon/doctor.ts'
import { loadGlobalSettings } from '../daemon/global.ts'
import { DETECTORS } from '../detectors/index.ts'
import { type FixEnv } from '../fix/env.ts'
import { planFix } from '../fix/index.ts'
import { deliver } from '../notify/channels.ts'
import { type Message } from '../notify/types.ts'
import type { Ctx } from '../core/ctx.ts'
import { couldNotRunLines, plural, wrap } from './format.ts'
import { archivedLines, tierTable } from './tier-text.ts'
import { writeUnit } from './unit.ts'
import type { CliIo } from './run.ts'

export type InitOptions = {
    dirs: string[]
    depth: number
    yes: boolean
    select: string | undefined
    modeProd: string | undefined
    modeSide: string | undefined
    appModes: string | undefined
    ntfy: string | undefined
    webhook: string | undefined
    webUrl: string | undefined
    unitDir: string | undefined
    systemd: boolean
}

const KIND_WORDS: Record<string, [string, string]> = {
    'deps/lockfile-drift': ['lockfile update', 'lockfile updates'],
    'deps/flake-input-stale': ['flake update', 'flake updates'],
    'deps/nix-hash-stale': ['nix hash refresh', 'nix hash refreshes'],
    'deps/outdated': ['dependency update', 'dependency updates'],
    'security/vuln': ['security update', 'security updates'],
    'hygiene/no-readme': ['missing README', 'missing READMEs'],
    'hygiene/no-gitignore': ['missing .gitignore', 'missing .gitignores'],
    'hygiene/no-license': ['missing license', 'missing licenses'],
}

function kindCount(count: number, detector: string): string {
    const words = KIND_WORDS[detector]
    if (words) return `${count} ${count === 1 ? words[0] : words[1]}`
    const name = detector.split('/').at(-1)?.replaceAll('-', ' ') ?? detector
    return `${count} ${name}`
}

export type ModeSummary = {
    mode: Mode
    alone: Record<string, number>
    wait: number
    reportedOnly: number
}

export async function summarise(
    env: FixEnv,
    apps: App[],
    mode: Mode,
): Promise<ModeSummary> {
    const out: ModeSummary = { mode, alone: {}, wait: 0, reportedOnly: 0 }
    for (const app of apps)
        for (const finding of listFindings(env.db, { app: app.id })) {
            if (finding.state !== 'open') continue
            if (!['deterministic', 'agent', 'merge-pr'].includes(finding.fix)) {
                out.reportedOnly++
                continue
            }
            const plan = await planFix(env, finding.id, false, mode)
            if (!plan.eligible) {
                out.reportedOnly++
                continue
            }
            if (plan.alone)
                out.alone[finding.detector] =
                    (out.alone[finding.detector] ?? 0) + 1
            else out.wait++
        }
    return out
}

const reported = (n: number): string =>
    `${plural(n, 'finding')} ${n === 1 ? 'is' : 'are'} only reported`

export function summaryLine(summary: ModeSummary): string {
    const alone = Object.entries(summary.alone)
    const aloneCount = alone.reduce((sum, [, n]) => sum + n, 0)
    const detail =
        alone.length > 0 ?
            ` (${alone.map(([detector, n]) => kindCount(n, detector)).join(', ')})`
        :   ''
    return `in ${summary.mode}, ${aloneCount} fix${aloneCount === 1 ? '' : 'es'} would merge alone today${detail}, ${summary.wait} would wait for you, ${reported(summary.reportedOnly)}`
}

function checkMode(flagName: string, value: string): Mode {
    if (!MODES.includes(value as Mode))
        throw new UsageError(`${flagName} must be one of ${MODES.join(', ')}`)
    return value as Mode
}

function parseAppModes(text: string | undefined): Map<string, Mode> {
    const out = new Map<string, Mode>()
    for (const part of (text ?? '').split(',').filter(Boolean)) {
        const [name, mode] = part.split('=')
        if (!name || !mode)
            throw new UsageError(
                '--mode wants app=mode pairs, like shop=propose,blog=report',
            )
        out.set(name.trim(), checkMode('--mode', mode.trim()))
    }
    return out
}

function ntfyParts(value: string): { url: string; topic: string } | null {
    try {
        const parsed = new URL(value)
        const topic = parsed.pathname.replace(/^\/+|\/+$/g, '')
        if (!topic || topic.includes('/')) return null
        return { url: parsed.origin, topic }
    } catch {
        return null
    }
}

function httpAddress(value: string): string | null {
    try {
        const url = new URL(value)
        return url.protocol === 'http:' || url.protocol === 'https:' ?
                url.href.replace(/\/+$/, '')
            :   null
    } catch {
        return null
    }
}

export async function runInit(
    io: CliIo,
    env: QueryEnv,
    options: InitOptions,
    fixEnv: FixEnv,
): Promise<void> {
    const { db, ctx } = env
    const say = (line = ''): void => io.out(`${line}\n`)
    const ask = async (question: string, fallback: string): Promise<string> => {
        if (options.yes || !io.ask) return fallback
        return (await io.ask(question, fallback)).trim() || fallback
    }
    const tierFlags = new Map<Tier, Mode>()
    if (options.modeProd)
        tierFlags.set('prod', checkMode('--mode-prod', options.modeProd))
    if (options.modeSide)
        tierFlags.set('side', checkMode('--mode-side', options.modeSide))
    const appFlags = parseAppModes(options.appModes)

    say('1. What the tool needs')
    const health = await runDoctor({
        db,
        ctx,
        home: env.home,
        configDir: env.configDir,
        env: io.env,
    })
    for (const check of health.checks) {
        if (check.ok || check.id === 'tick') continue
        say(
            `  ${check.required ? 'missing' : 'optional'}: ${check.label}: ${check.detail}${check.fix ? `; ${check.fix}` : ''}`,
        )
    }
    if (health.checks.every((c) => c.ok || c.id === 'tick'))
        say('  everything it needs is there')

    say()
    say('2. Your repositories')
    const dirs = options.dirs.length > 0 ? options.dirs : [process.cwd()]
    const found = await discover(db, ctx, dirs, options.depth)
    let selected: typeof found.candidates = []
    if (found.candidates.length === 0)
        say(`  no new repositories under ${dirs.join(', ')}`)
    else {
        const shown = found.candidates.filter((c) => c.tier !== 'archived')
        if (shown.length > 0)
            say(
                tierTable(
                    ['#', 'NAME', 'TIER', 'LAST COMMIT'],
                    shown.map((c, i) => ({
                        cells: [
                            String(i + 1),
                            c.name,
                            c.tier,
                            c.lastCommit?.slice(0, 10) ?? 'never',
                        ],
                        name: c.name,
                        tier: c.tier,
                        why: c.tierReasons,
                    })),
                ),
            )
        for (const line of archivedLines(
            found.candidates
                .filter((c) => c.tier === 'archived')
                .map((c) => ({
                    name: c.name,
                    path: c.path,
                    why: c.tierReasons,
                })),
        ))
            say(line)
        const fallback = 'active'
        const answer =
            options.select
            ?? (await ask(
                'Add which? all, active (not archived), a tier, numbers like 1,3, or none',
                fallback,
            ))
        const picks = answer.split(',').map((x) => x.trim())
        selected = found.candidates.filter((c) =>
            picks.some(
                (p) =>
                    p === 'all'
                    || (p === 'active' && c.tier !== 'archived')
                    || p === c.tier
                    || p === c.name
                    || p === String(shown.indexOf(c) + 1),
            ),
        )
        if (answer === 'none') selected = []
    }
    for (const candidate of selected) {
        const { app } = await addApp(db, ctx, candidate.path)
        if (candidate.tier !== app.tier) setTier(db, ctx, app, candidate.tier)
    }
    const chosen = new Set(
        [...selected.map((c) => c.path), ...found.alreadyAdded].map(
            (path) => findApp(db, path)?.id,
        ),
    )
    let apps = listApps(db).filter((a) => chosen.has(a.id))
    say(
        `  ${selected.length} added, ${found.alreadyAdded.length} already known`,
    )
    if (apps.length === 0) {
        say()
        say('Nothing to look at yet: run `maintain init <directory>` again.')
        return
    }

    say()
    say('3. A first look (reads only: nothing is changed)')
    const quiet: Ctx = {
        ...ctx,
        log: (level, message) => {
            if (level === 'error') ctx.log(level, message)
        },
    }
    const runs = await scan(db, quiet, apps, {
        detectors: DETECTORS,
        home: env.home,
    })
    // The first look moves an app with a place online to a copy of it.
    apps = listApps(db).filter((a) => chosen.has(a.id))
    const failed = runs.filter((r) => !r.ok || r.skipped).length
    const total = runs.reduce((sum, r) => sum + r.found, 0)
    say(`  ${plural(total, 'finding')} on ${plural(apps.length, 'app')}`)
    if (failed > 0)
        for (const line of couldNotRunLines(runs))
            say(wrap(line, 76).replaceAll('\n', '\n    ').replace(/^/, '  '))
    for (const mode of MODES)
        say(`  ${summaryLine(await summarise(fixEnv, apps, mode))}`)

    say()
    say('4. What the tool may do on each app')
    say(
        '  propose: prepares a branch you approve. auto: merges alone only what a safe recipe changed and your checks passed.',
    )
    say(
        '  On a prod app, auto still merges only those safe updates, with a revert if CI turns red; everything else waits for you.',
    )
    for (const tier of TIERS) {
        const inTier: App[] = []
        for (const app of apps)
            if ((await resolvePolicy(ctx, app, env.configDir)).tier === tier)
                inTier.push(app)
        if (inTier.length === 0) continue
        const flagged = tierFlags.get(tier)
        const answer =
            flagged
            ?? (await ask(
                `Mode for the ${inTier.length} ${tier} app${inTier.length === 1 ? '' : 's'}: propose, auto, or Enter to leave it unset`,
                '',
            ))
        if (!MODES.includes(answer as Mode)) {
            say(`  ${tier}: left unset (nothing acts there until you choose)`)
            continue
        }
        const via = flagged ? 'flag' : 'init prompt'
        for (const app of inTier) setMode(db, ctx, app, answer as Mode, via)
        say(`  ${tier}: ${answer}`)
    }
    for (const [name, mode] of appFlags) {
        const app = findApp(db, name)
        if (!app)
            throw new UsageError(`--mode: no registered app called "${name}"`)
        setMode(db, ctx, app, mode, 'flag')
        say(`  ${app.id}: ${mode}`)
    }
    for (;;) {
        const extra = await ask(
            'A different mode for one app? name=mode, or Enter to go on',
            '',
        )
        if (!extra) break
        const [name, mode] = extra.split('=')
        const app = findApp(db, name?.trim() ?? '')
        if (!app || !MODES.includes(mode as Mode)) {
            say('  not understood: use name=propose|auto')
            continue
        }
        setMode(db, ctx, app, mode as Mode, 'init prompt')
        say(`  ${app.id}: ${mode}`)
    }
    const unset = listApps(db).filter(
        (a) => apps.some((x) => x.id === a.id) && !a.policy.mode,
    )
    if (unset.length > 0)
        say(
            `  no mode chosen for ${unset.length} app${unset.length === 1 ? '' : 's'}: run \`maintain mode <app>... <propose|auto>\` (or --tier side, --all). Until then nothing acts on them.`,
        )

    say()
    say('5. Notifications and the web app')
    const settings = await loadGlobalSettings(ctx, env.configDir)
    if (settings.notify.ntfy || settings.notify.webhook)
        say('  a channel is already set in config.toml: left as it is')
    else {
        const ntfyAnswer =
            options.ntfy
            ?? (await ask(
                'ntfy topic address (like https://ntfy.sh/your-topic), or Enter to skip',
                '',
            ))
        const webhook =
            options.webhook
            ?? (ntfyAnswer ? '' : (
                await ask('webhook address, or Enter to skip', '')
            ))
        const ntfy = ntfyAnswer ? ntfyParts(ntfyAnswer) : null
        const hook = webhook ? httpAddress(webhook) : null
        if (ntfyAnswer && !ntfy) say('  that is not a topic address: skipped')
        else if (!ntfy && webhook && !hook)
            say('  that is not a web address: skipped')
        else if (ntfy || hook) {
            const channel = {
                ntfy: ntfy ? { ...ntfy, tokenFile: null } : null,
                webhook: ntfy || !hook ? null : { url: hook },
                digestHour: 9,
                heartbeat: false,
                mail: null,
            }
            const message: Message = {
                kind: 'heartbeat',
                title: `${BRAND}: test notification`,
                body: 'If you read this, notifications work.',
                link: null,
                priority: 'default',
                sections: {},
            }
            const result = await deliver(ctx, channel, message, [])
            const errors = Object.values(result.errors)
            if (errors.length > 0)
                say(`  the test push failed: ${errors.join('; ')}: not saved`)
            else {
                const ok = (
                    await ask('Test push sent. Did it arrive? y/n', 'y')
                ).toLowerCase()
                if (ok.startsWith('y')) {
                    if (ntfy)
                        writeConfigKeys(env.configDir, ['notify', 'ntfy'], {
                            url: ntfy.url,
                            topic: ntfy.topic,
                        })
                    else
                        writeConfigKeys(env.configDir, ['notify', 'webhook'], {
                            url: hook as string,
                        })
                    say('  saved to config.toml')
                } else say('  not saved: check the address and run init again')
            }
        } else
            say('  skipped: you will see findings only with `maintain status`')
    }
    if (settings.baseUrl) say(`  web app address: ${settings.baseUrl}`)
    else if (options.yes && !options.webUrl)
        say('  web app address: not set (maintain start answers on port 4680)')
    else {
        const web = httpAddress(
            options.webUrl
                ?? (await ask(
                    'Address of the web app, for links in notifications (Enter for http://127.0.0.1:4680)',
                    'http://127.0.0.1:4680',
                )),
        )
        if (!web) say('  that is not a web address: skipped')
        else {
            writeConfigKeys(env.configDir, ['web'], { baseUrl: web })
            say(`  web app: ${web} (start it with \`maintain start\`)`)
        }
    }

    say()
    say('6. Keeping it running')
    const unitWanted =
        options.systemd
        || options.unitDir !== undefined
        || (
            await ask(
                'Write a systemd user service so it runs in the background? y/n',
                'n',
            )
        )
            .toLowerCase()
            .startsWith('y')
    if (unitWanted) {
        const { file, commands } = writeUnit(io, options.unitDir)
        say(`  wrote ${file}`)
        say('  to start it now and at every login, run:')
        for (const command of commands) say(`    ${command}`)
    } else
        say(
            '  not installed: run `maintain start` yourself, or `maintain install --systemd` later (NixOS: the home-manager module)',
        )
    say()
    say('If it ever bothers you:')
    say('  pause everything:  maintain pause   (maintain resume to lift it)')
    say('  stop it:           systemctl --user disable --now maintain')
    say(
        '  remove it:         maintain uninstall   (never touches your repositories)',
    )
}
