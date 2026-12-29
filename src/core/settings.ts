import { join } from 'node:path'
import type { Ctx } from './ctx.ts'
import type { App } from './registry.ts'
import { clampSections } from './ceiling.ts'
import { ConfigError } from './errors.ts'
import { validateProd } from './prod-config.ts'
import { validateRelease } from './release-config.ts'
import { isAddress, parseServer } from '../notify/smtp.ts'
import { type Table, fail, isTable, parseToml, rejectUnknown } from './toml.ts'
import { WATCHERS, type Watcher } from './types.ts'

export const MINUTE_MS = 60_000
export const HOUR_MS = 60 * MINUTE_MS
export const DAY_MS = 24 * HOUR_MS

export const DEFAULT_INTERVAL_MS: Record<Watcher, number> = {
    ci: 15 * MINUTE_MS,
    security: 6 * HOUR_MS,
    deps: DAY_MS,
    hygiene: DAY_MS,
    review: 7 * DAY_MS,
    prod: 10 * MINUTE_MS,
    jobs: 15 * MINUTE_MS,
    release: DAY_MS,
}

export const GLOBAL_SECTIONS = [
    'schedule',
    'watchers',
    'detectors',
    'notify',
    'web',
    'daemon',
    'prod',
    'review',
    'ai',
    'git',
] as const
export const REPO_SECTIONS = [
    'schedule',
    'watchers',
    'detectors',
    'prod',
    'release',
] as const

export type Sections = {
    schedule: Partial<Record<Watcher, number>>
    watchers: Partial<Record<Watcher, boolean>>
    detectors: Record<string, boolean>
}

export type NotifySettings = {
    digestHour: number
    heartbeat: boolean
    ntfy: { url: string; topic: string; tokenFile: string | null } | null
    webhook: { url: string } | null
    // The host's mail server, without which no mail is offered.
    mail: MailSettings | null
}

export type MailSettings = {
    from: string
    server: string
    passwordFile: string | null
}

export type ReviewSettings = {
    maxPerTick: number
    maxPerDay: number
    budgetUsdPerMonth: number
    budgetUsdPerRun: number
    budgetUsdPerBuild: number
    maxBuildLines: number
    model: string
    timeoutMinutes: number
}

export const DEFAULT_REVIEW: ReviewSettings = {
    maxPerTick: 1,
    maxPerDay: 2,
    budgetUsdPerMonth: 20,
    budgetUsdPerRun: 2,
    budgetUsdPerBuild: 5,
    maxBuildLines: 1500,
    model: 'sonnet',
    timeoutMinutes: 20,
}

export const WAYS_IN = ['claude', 'chatgpt', 'key'] as const
export type WayIn = (typeof WAYS_IN)[number]

export type AiSettings = {
    engine: 'claude' | 'codex' | null
    dailyUsd: number
    // null leaves it to where this runs.
    waysIn: WayIn[] | null
    claude: { apiKeyFile?: string; tokenFile?: string }
    codex: { apiKeyFile?: string }
}

export const DEFAULT_AI: AiSettings = {
    engine: null,
    dailyUsd: 5,
    waysIn: null,
    claude: {},
    codex: {},
}

export type GlobalSettings = Sections & {
    ai: AiSettings
    notify: NotifySettings
    baseUrl: string | null
    trials: string | null
    retentionDays: number
    appsAtOnce: number
    dryRun: boolean
    review: ReviewSettings
}

const UNIT_MS = { s: 1000, m: MINUTE_MS, h: HOUR_MS, d: DAY_MS } as const

export function parseDuration(
    file: string,
    key: string,
    value: unknown,
): number {
    const match = typeof value === 'string' && /^(\d+)([mhd])$/.exec(value)
    if (!match || Number(match[1]) < 1)
        return fail(file, key, 'a duration like "15m", "6h" or "30d"')
    return Number(match[1]) * UNIT_MS[match[2] as keyof typeof UNIT_MS]
}

function booleans(
    file: string,
    table: Table,
    prefix: string,
    known?: readonly string[],
): Record<string, boolean> {
    if (known) rejectUnknown(file, table, prefix, known)
    const out: Record<string, boolean> = {}
    for (const [key, value] of Object.entries(table)) {
        if (typeof value !== 'boolean')
            fail(file, `${prefix}${key}`, 'true or false')
        out[key] = value
    }
    return out
}

function section(file: string, table: Table, key: string): Table | undefined {
    const value = table[key]
    if (value === undefined) return undefined
    if (!isTable(value)) return fail(file, key, 'a table')
    return value
}

function string(file: string, key: string, value: unknown): string {
    if (typeof value !== 'string' || value === '')
        return fail(file, key, 'a non-empty string')
    return value
}

function url(file: string, key: string, value: unknown): string {
    const text = string(file, key, value)
    try {
        const parsed = new URL(text)
        if (parsed.protocol === 'http:' || parsed.protocol === 'https:')
            return text.replace(/\/+$/, '')
    } catch {}
    return fail(file, key, 'an http or https URL')
}

// Browsers share cookies under this much of a name. A country's second level, as in `co.uk`, counts for nothing.
function sharedDomain(host: string): string {
    if (/^[\d.]+$|:/.test(host)) return host
    const second = /(^|\.)(ac|co|com|edu|gob|gouv|gov|net|org)\.[a-z]{2}$/
    return host
        .split('.')
        .slice(second.test(host) ? -3 : -2)
        .join('.')
}

export const sameCookies = (a: string, b: string): boolean =>
    sharedDomain(a.toLowerCase()) === sharedDomain(b.toLowerCase())

// `https://*.` and the domain changes are tried under.
export function trialAddress({
    trials,
    baseUrl,
}: Pick<GlobalSettings, 'trials' | 'baseUrl'>): string | null {
    if (trials === null) return null
    const file = 'config.toml'
    const domain =
        /^https:\/\/\*\.([a-z\d-]+(?:\.[a-z\d-]+)+(?::\d+)?)\/?$/.exec(
            trials.toLowerCase(),
        )?.[1]
    if (!domain)
        return fail(
            file,
            'web.trials',
            'an address like "https://*.trial.example.net"',
        )
    if (!baseUrl)
        throw new ConfigError(
            `${file}: web.trials needs web.baseUrl, the address of the page, to be sure the two share no cookie`,
        )
    const page = new URL(baseUrl).hostname
    if (sameCookies(domain.replace(/:\d+$/, ''), page))
        throw new ConfigError(
            `${file}: web.trials is under the same domain as the page (${page}), and browsers share cookies under one domain: a change being tried could reach the sign-in. Give it another domain`,
        )
    return `https://*.${domain.replace(/:443$/, '')}`
}

function parseNotify(file: string, value: Table): NotifySettings {
    rejectUnknown(file, value, 'notify.', [
        'digestHour',
        'heartbeat',
        'ntfy',
        'webhook',
        'mail',
    ])
    const out: NotifySettings = {
        digestHour: 9,
        heartbeat: false,
        ntfy: null,
        webhook: null,
        mail: null,
    }
    if (value.digestHour !== undefined) {
        const hour = value.digestHour
        if (
            typeof hour !== 'number'
            || !Number.isInteger(hour)
            || hour < 0
            || hour > 23
        )
            fail(file, 'notify.digestHour', 'a whole hour, 0 to 23')
        out.digestHour = hour as number
    }
    if (value.heartbeat !== undefined) {
        if (typeof value.heartbeat !== 'boolean')
            fail(file, 'notify.heartbeat', 'true or false')
        out.heartbeat = value.heartbeat as boolean
    }
    const ntfy = section(file, value, 'ntfy')
    if (ntfy) {
        rejectUnknown(file, ntfy, 'notify.ntfy.', ['url', 'topic', 'tokenFile'])
        out.ntfy = {
            url: url(file, 'notify.ntfy.url', ntfy.url),
            topic: string(file, 'notify.ntfy.topic', ntfy.topic),
            tokenFile:
                ntfy.tokenFile === undefined ?
                    null
                :   string(file, 'notify.ntfy.tokenFile', ntfy.tokenFile),
        }
    }
    const webhook = section(file, value, 'webhook')
    if (webhook) {
        rejectUnknown(file, webhook, 'notify.webhook.', ['url'])
        out.webhook = { url: url(file, 'notify.webhook.url', webhook.url) }
    }
    const mail = section(file, value, 'mail')
    if (mail) {
        rejectUnknown(file, mail, 'notify.mail.', [
            'from',
            'server',
            'passwordFile',
        ])
        const from = string(file, 'notify.mail.from', mail.from)
        if (!isAddress(from))
            fail(file, 'notify.mail.from', 'a mail address, without a name')
        const server = string(file, 'notify.mail.server', mail.server)
        if (!parseServer(server))
            fail(
                file,
                'notify.mail.server',
                'such as "smtps://user@host:465" or "smtp://user@host:587"',
            )
        out.mail = {
            from,
            server,
            passwordFile:
                mail.passwordFile === undefined ?
                    null
                :   string(file, 'notify.mail.passwordFile', mail.passwordFile),
        }
    }
    return out
}

function parseReview(file: string, value: Table): ReviewSettings {
    rejectUnknown(file, value, 'review.', Object.keys(DEFAULT_REVIEW))
    const out = { ...DEFAULT_REVIEW }
    for (const key of [
        'maxPerTick',
        'maxPerDay',
        'maxBuildLines',
        'timeoutMinutes',
    ] as const) {
        const entry = value[key]
        if (entry === undefined) continue
        if (typeof entry !== 'number' || !Number.isInteger(entry) || entry < 1)
            fail(file, `review.${key}`, 'a whole number, 1 or more')
        out[key] = entry
    }
    for (const key of [
        'budgetUsdPerMonth',
        'budgetUsdPerRun',
        'budgetUsdPerBuild',
    ] as const) {
        const entry = value[key]
        if (entry === undefined) continue
        if (typeof entry !== 'number' || entry < 0)
            fail(file, `review.${key}`, 'a number of dollars, 0 or more')
        out[key] = entry
    }
    if (value.model !== undefined)
        out.model = string(file, 'review.model', value.model)
    return out
}

function parseAi(file: string, value: Table): AiSettings {
    rejectUnknown(file, value, 'ai.', Object.keys(DEFAULT_AI))
    const files = <K extends string>(
        name: 'claude' | 'codex',
        keys: readonly K[],
    ): Partial<Record<K, string>> => {
        const table = section(file, value, name)
        if (!table) return {}
        rejectUnknown(file, table, `ai.${name}.`, keys)
        return Object.fromEntries(
            keys.flatMap((key) => {
                if (table[key] === undefined) return []
                const path = string(file, `ai.${name}.${key}`, table[key])
                if (!/^(\/|~\/)/.test(path))
                    fail(file, `ai.${name}.${key}`, 'a full path or ~/…')
                return [[key, path]]
            }),
        ) as Partial<Record<K, string>>
    }
    const { engine, dailyUsd = DEFAULT_AI.dailyUsd, waysIn } = value
    if (engine !== undefined && engine !== 'claude' && engine !== 'codex')
        fail(file, 'ai.engine', '"claude" or "codex"')
    if (typeof dailyUsd !== 'number' || !(dailyUsd >= 0))
        fail(file, 'ai.dailyUsd', 'a number of dollars, 0 or more')
    if (
        waysIn !== undefined
        && !(
            Array.isArray(waysIn)
            && waysIn.every((way) => WAYS_IN.includes(way as WayIn))
        )
    )
        fail(file, 'ai.waysIn', 'a list of "claude", "chatgpt" and "key"')
    return {
        engine: (engine as AiSettings['engine']) ?? null,
        dailyUsd: dailyUsd as number,
        waysIn: (waysIn as WayIn[] | undefined) ?? null,
        claude: files('claude', ['apiKeyFile', 'tokenFile']),
        codex: files('codex', ['apiKeyFile']),
    }
}

export function parseSections(
    file: string,
    table: Table,
    scope: 'global' | 'repo',
): Sections & Partial<Omit<GlobalSettings, keyof Sections>> {
    const schedule: Sections['schedule'] = {}
    const scheduleTable = section(file, table, 'schedule')
    if (scheduleTable) {
        rejectUnknown(file, scheduleTable, 'schedule.', WATCHERS)
        for (const watcher of WATCHERS)
            if (scheduleTable[watcher] !== undefined)
                schedule[watcher] = parseDuration(
                    file,
                    `schedule.${watcher}`,
                    scheduleTable[watcher],
                )
    }
    const watchersTable = section(file, table, 'watchers')
    const watchers = (
        watchersTable ?
            booleans(file, watchersTable, 'watchers.', WATCHERS)
        :   {}) as Sections['watchers']
    const detectorsTable = section(file, table, 'detectors')
    const detectors =
        detectorsTable ? booleans(file, detectorsTable, 'detectors.') : {}
    validateProd(file, table, scope)
    validateRelease(file, table)
    const out: ReturnType<typeof parseSections> = {
        schedule,
        watchers,
        detectors,
    }
    if (scope === 'repo') return out
    const notify = section(file, table, 'notify')
    if (notify) out.notify = parseNotify(file, notify)
    const web = section(file, table, 'web')
    if (web) {
        rejectUnknown(file, web, 'web.', ['baseUrl', 'token', 'trials'])
        if (web.baseUrl !== undefined)
            out.baseUrl = url(file, 'web.baseUrl', web.baseUrl)
        if (web.trials !== undefined)
            out.trials = string(file, 'web.trials', web.trials)
    }
    const review = section(file, table, 'review')
    if (review) out.review = parseReview(file, review)
    const ai = section(file, table, 'ai')
    if (ai) out.ai = parseAi(file, ai)
    const daemon = section(file, table, 'daemon')
    if (daemon) {
        rejectUnknown(file, daemon, 'daemon.', [
            'retentionDays',
            'appsAtOnce',
            'dryRun',
        ])
        const { dryRun } = daemon
        if (dryRun !== undefined) {
            if (typeof dryRun !== 'boolean')
                fail(file, 'daemon.dryRun', 'true or false')
            out.dryRun = dryRun as boolean
        }
        const atOnce = daemon.appsAtOnce
        if (atOnce !== undefined) {
            if (
                typeof atOnce !== 'number'
                || !Number.isInteger(atOnce)
                || atOnce < 1
            )
                fail(file, 'daemon.appsAtOnce', 'a whole number, 1 or more')
            out.appsAtOnce = atOnce as number
        }
        const days = daemon.retentionDays
        if (days !== undefined) {
            if (typeof days !== 'number' || !Number.isInteger(days) || days < 1)
                fail(
                    file,
                    'daemon.retentionDays',
                    'a whole number of days, 1 or more',
                )
            out.retentionDays = days as number
        }
    }
    return out
}

export const DEFAULT_SETTINGS: GlobalSettings = {
    schedule: {},
    watchers: {},
    detectors: {},
    notify: {
        digestHour: 9,
        heartbeat: false,
        ntfy: null,
        webhook: null,
        mail: null,
    },
    baseUrl: null,
    trials: null,
    retentionDays: 30,
    appsAtOnce: 2,
    dryRun: false,
    review: DEFAULT_REVIEW,
    ai: DEFAULT_AI,
}

export type Effective = {
    intervalMs: Record<Watcher, number>
    watcherOn: Record<Watcher, boolean>
    detectorOff: Set<string>
    detectorOn: Set<string>
}

export function effective(global: Sections, repo?: Sections): Effective {
    const intervalMs = { ...DEFAULT_INTERVAL_MS }
    const watcherOn = Object.fromEntries(
        WATCHERS.map((w) => [w, true]),
    ) as Record<Watcher, boolean>
    const detectorOff = new Set<string>()
    const detectorOn = new Set<string>()
    for (const layer of repo ? [global, repo] : [global]) {
        for (const watcher of WATCHERS) {
            const interval = layer.schedule[watcher]
            if (interval !== undefined) intervalMs[watcher] = interval
            const on = layer.watchers[watcher]
            if (on !== undefined) watcherOn[watcher] = on
        }
        for (const [id, on] of Object.entries(layer.detectors)) {
            detectorOff.delete(id)
            detectorOn.delete(id)
            if (on) detectorOn.add(id)
            else detectorOff.add(id)
        }
    }
    return { intervalMs, watcherOn, detectorOff, detectorOn }
}

export function detectorEnabled(
    settings: Effective,
    detector: { id: string; watcher: Watcher },
): boolean {
    if (settings.detectorOff.has(detector.id)) return false
    return settings.watcherOn[detector.watcher]
}

export async function loadAppSettings(
    ctx: Ctx,
    app: App,
    global: GlobalSettings,
): Promise<Effective & { overreach: string[] }> {
    const file = join(app.path, '.maintain.toml')
    const text = await ctx.readFile(file)
    const base = effective(global)
    if (text === null) return { ...base, overreach: [] }
    const table = parseToml(file, text)
    const repo = parseSections(file, table, 'repo')
    const clamped = clampSections(global, base.intervalMs, repo)
    return {
        ...effective(global, clamped.value),
        overreach: [
            ...clamped.overreach,
            ...(table.prod === undefined ? [] : ['prod']),
        ],
    }
}
