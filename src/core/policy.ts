import { join } from 'node:path'
import type { Ctx } from './ctx.ts'
import { ConfigError } from './errors.ts'
import type { App } from './registry.ts'
import { MODES, type Mode, type Policy, TIERS, type Tier } from './types.ts'

export const DEFAULT_POLICY: Policy = {
    mode: 'auto',
    autoMerge: [],
    maxFixesPerDay: 5,
    maxAttempts: 2,
    budgetUsdPerFix: 2,
}

export type SecurityConfig = { allow: string[]; history: boolean }

export type DepsConfig = { flakeMaxAgeDays: number; minReleaseAgeDays: number }

export const DEFAULT_DEPS: DepsConfig = {
    flakeMaxAgeDays: 30,
    minReleaseAgeDays: 5,
}

export type RepoConfig = {
    tier?: Tier
    policy: Partial<Policy>
    security: SecurityConfig
    deps: Partial<DepsConfig>
}

type Table = Record<string, unknown>

function isTable(value: unknown): value is Table {
    return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function fail(file: string, key: string, expected: string): never {
    throw new ConfigError(`${file}: ${key} must be ${expected}`)
}

function parseToml(file: string, text: string): Table {
    try {
        return Bun.TOML.parse(text) as Table
    } catch (error) {
        throw new ConfigError(
            `${file}: not valid TOML (${(error as Error).message})`,
        )
    }
}

function rejectUnknown(
    file: string,
    table: Table,
    prefix: string,
    known: string[],
): void {
    for (const key of Object.keys(table))
        if (!known.includes(key))
            throw new ConfigError(`${file}: unknown key ${prefix}${key}`)
}

export function parsePolicyTable(
    file: string,
    value: unknown,
    prefix = 'policy.',
): Partial<Policy> {
    if (!isTable(value)) return fail(file, prefix.slice(0, -1), 'a table')
    rejectUnknown(file, value, prefix, [
        'mode',
        'autoMerge',
        'maxFixesPerDay',
        'maxAttempts',
        'budgetUsdPerFix',
    ])
    const out: Partial<Policy> = {}
    if (value.mode !== undefined) {
        if (!MODES.includes(value.mode as Mode))
            fail(file, `${prefix}mode`, `one of ${MODES.join(', ')}`)
        out.mode = value.mode as Mode
    }
    if (value.autoMerge !== undefined) {
        if (
            !Array.isArray(value.autoMerge)
            || !value.autoMerge.every((kind) => typeof kind === 'string')
        )
            fail(file, `${prefix}autoMerge`, 'a list of finding kinds')
        out.autoMerge = value.autoMerge as string[]
    }
    for (const key of ['maxFixesPerDay', 'maxAttempts'] as const) {
        const entry = value[key]
        if (entry === undefined) continue
        if (typeof entry !== 'number' || !Number.isInteger(entry) || entry < 0)
            fail(file, `${prefix}${key}`, 'a whole number, 0 or more')
        out[key] = entry
    }
    if (value.budgetUsdPerFix !== undefined) {
        if (
            typeof value.budgetUsdPerFix !== 'number'
            || value.budgetUsdPerFix < 0
        )
            fail(file, `${prefix}budgetUsdPerFix`, 'a number, 0 or more')
        out.budgetUsdPerFix = value.budgetUsdPerFix
    }
    return out
}

function parseSecurityTable(file: string, value: unknown): SecurityConfig {
    if (!isTable(value)) return fail(file, 'security', 'a table')
    rejectUnknown(file, value, 'security.', ['allow', 'history'])
    const { allow = [], history = false } = value
    if (!Array.isArray(allow) || !allow.every((g) => typeof g === 'string'))
        fail(file, 'security.allow', 'a list of path globs')
    if (typeof history !== 'boolean')
        fail(file, 'security.history', 'true or false')
    return { allow: allow as string[], history }
}

export function parseDepsTable(
    file: string,
    value: unknown,
): Partial<DepsConfig> {
    if (!isTable(value)) return fail(file, 'deps', 'a table')
    rejectUnknown(file, value, 'deps.', Object.keys(DEFAULT_DEPS))
    const out: Partial<DepsConfig> = {}
    for (const key of Object.keys(DEFAULT_DEPS) as (keyof DepsConfig)[]) {
        const entry = value[key]
        if (entry === undefined) continue
        if (typeof entry !== 'number' || !Number.isInteger(entry) || entry < 0)
            fail(file, `deps.${key}`, 'a whole number of days, 0 or more')
        out[key] = entry
    }
    return out
}

export function parseRepoConfig(file: string, text: string): RepoConfig {
    const table = parseToml(file, text)
    rejectUnknown(file, table, '', ['tier', 'policy', 'security', 'deps'])
    const config: RepoConfig = {
        policy: {},
        security: { allow: [], history: false },
        deps: {},
    }
    if (table.security !== undefined)
        config.security = parseSecurityTable(file, table.security)
    if (table.tier !== undefined) {
        if (!TIERS.includes(table.tier as Tier))
            fail(file, 'tier', `one of ${TIERS.join(', ')}`)
        config.tier = table.tier as Tier
    }
    if (table.policy !== undefined)
        config.policy = parsePolicyTable(file, table.policy)
    if (table.deps !== undefined) config.deps = parseDepsTable(file, table.deps)
    return config
}

export function parseGlobalConfig(file: string, text: string): Partial<Policy> {
    const table = parseToml(file, text)
    rejectUnknown(file, table, '', ['policy'])
    return table.policy === undefined ?
            {}
        :   parsePolicyTable(file, table.policy)
}

export async function resolvePolicy(
    ctx: Ctx,
    app: App,
    configDirectory: string,
): Promise<{ policy: Policy; tier: Tier }> {
    const globalFile = join(configDirectory, 'config.toml')
    const globalText = await ctx.readFile(globalFile)
    const repoFile = join(app.path, '.maintain.toml')
    const repoText = await ctx.readFile(repoFile)
    const global =
        globalText === null ? {} : parseGlobalConfig(globalFile, globalText)
    const repo: RepoConfig =
        repoText === null ?
            { policy: {}, security: { allow: [], history: false }, deps: {} }
        :   parseRepoConfig(repoFile, repoText)
    return {
        policy: { ...DEFAULT_POLICY, ...global, ...app.policy, ...repo.policy },
        tier: repo.tier ?? app.tier,
    }
}

export async function resolveDepsConfig(
    ctx: Ctx,
    app: App,
): Promise<DepsConfig> {
    const file = join(app.path, '.maintain.toml')
    const text = await ctx.readFile(file)
    const repo = text === null ? null : parseRepoConfig(file, text)
    return { ...DEFAULT_DEPS, ...repo?.deps }
}
