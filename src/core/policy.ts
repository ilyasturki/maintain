import { join } from 'node:path'
import type { Ctx } from './ctx.ts'
import { GLOBAL_SECTIONS, REPO_SECTIONS, parseSections } from './settings.ts'
import { fail, isTable, parseToml, rejectUnknown } from './toml.ts'
import { keepInside } from './inside.ts'
import type { App } from './registry.ts'
import { clampDeps, clampFix, clampPolicy } from './ceiling.ts'
import { freedomOfMode } from './focus.ts'
import { tierDefaults } from './policy-defaults.ts'
import {
    BOT_PRS,
    type BotPrs,
    currentMode,
    MODES,
    type Mode,
    type Policy,
    TIERS,
    type Tier,
} from './types.ts'

export const DEFAULT_POLICY: Policy = {
    mode: 'propose',
    autoMerge: [],
    maxFixesPerDay: 5,
    maxAttempts: 2,
    budgetUsdPerFix: 2,
    agentAutoMerge: true,
    botAuthors: [],
    botPrMinAgeHours: 24,
}

export type FixLimits = {
    maxChangedLines: number
    maxFiles: number
    dailyBudgetUsd: number
    dailyAttempts: number
    backoffMinutes: number
    proofTimeoutMinutes: number
}

export const DEFAULT_FIX_LIMITS: FixLimits = {
    maxChangedLines: 400,
    maxFiles: 20,
    dailyBudgetUsd: 10,
    dailyAttempts: 60,
    backoffMinutes: 60,
    proofTimeoutMinutes: 30,
}

export type SecurityConfig = {
    allow: string[]
    history: boolean
    fixtures?: string[]
}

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
    verify?: string[]
    fix: Partial<FixLimits>
}

export type GlobalConfig = {
    policy: Partial<Policy>
    fix: Partial<FixLimits>
} & OwnerFix

export type OwnerFix = {
    allowUnsandboxed?: boolean
    // The apps whose code runs with the tools its flake.nix names.
    flakeApps?: string[]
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
        'agentAutoMerge',
        'botAuthors',
        'botPrMinAgeHours',
        'botPrs',
    ])
    const out: Partial<Policy> = {}
    if (value.mode !== undefined) {
        const mode = currentMode(value.mode)
        if (!MODES.includes(mode as Mode))
            fail(file, `${prefix}mode`, `one of ${MODES.join(', ')}`)
        out.mode = mode as Mode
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
    if (value.agentAutoMerge !== undefined) {
        if (typeof value.agentAutoMerge !== 'boolean')
            fail(file, `${prefix}agentAutoMerge`, 'true or false')
        out.agentAutoMerge = value.agentAutoMerge
    }
    if (value.botAuthors !== undefined) {
        if (
            !Array.isArray(value.botAuthors)
            || !value.botAuthors.every((name) => typeof name === 'string')
        )
            fail(file, `${prefix}botAuthors`, 'a list of account names')
        out.botAuthors = value.botAuthors as string[]
    }
    if (value.botPrMinAgeHours !== undefined) {
        if (
            typeof value.botPrMinAgeHours !== 'number'
            || !(value.botPrMinAgeHours >= 0)
        )
            fail(file, `${prefix}botPrMinAgeHours`, 'a number of hours')
        out.botPrMinAgeHours = value.botPrMinAgeHours
    }
    if (value.botPrs !== undefined) {
        if (!BOT_PRS.includes(value.botPrs as BotPrs))
            fail(file, `${prefix}botPrs`, `one of ${BOT_PRS.join(', ')}`)
        out.botPrs = value.botPrs as BotPrs
    }
    return out
}

function parseSecurityTable(file: string, value: unknown): SecurityConfig {
    if (!isTable(value)) return fail(file, 'security', 'a table')
    rejectUnknown(file, value, 'security.', ['allow', 'history', 'fixtures'])
    const { allow = [], history = false, fixtures } = value
    if (!Array.isArray(allow) || !allow.every((g) => typeof g === 'string'))
        fail(file, 'security.allow', 'a list of path globs')
    if (typeof history !== 'boolean')
        fail(file, 'security.history', 'true or false')
    if (
        fixtures !== undefined
        && (!Array.isArray(fixtures)
            || !fixtures.every((g) => typeof g === 'string'))
    )
        fail(file, 'security.fixtures', 'a list of path globs')
    return {
        allow: allow as string[],
        history,
        ...(fixtures === undefined ? {} : { fixtures: fixtures as string[] }),
    }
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

const FIX_KEYS = Object.keys(DEFAULT_FIX_LIMITS) as (keyof FixLimits)[]

function parseFixTable(
    file: string,
    value: unknown,
    global = false,
): Partial<FixLimits> & OwnerFix {
    if (!isTable(value)) return fail(file, 'fix', 'a table')
    rejectUnknown(
        file,
        value,
        'fix.',
        global ? [...FIX_KEYS, 'allowUnsandboxed', 'flakeApps'] : FIX_KEYS,
    )
    const out: Partial<FixLimits> & OwnerFix = {}
    if (global && value.allowUnsandboxed !== undefined) {
        if (typeof value.allowUnsandboxed !== 'boolean')
            fail(file, 'fix.allowUnsandboxed', 'true or false')
        out.allowUnsandboxed = value.allowUnsandboxed
    }
    if (global && value.flakeApps !== undefined) {
        if (
            !Array.isArray(value.flakeApps)
            || !value.flakeApps.every((id) => typeof id === 'string')
        )
            return fail(file, 'fix.flakeApps', 'a list of app names')
        out.flakeApps = value.flakeApps as string[]
    }
    for (const key of FIX_KEYS) {
        const entry = value[key]
        if (entry === undefined) continue
        if (typeof entry !== 'number' || entry < 0)
            fail(file, `fix.${key}`, 'a number, 0 or more')
        out[key] = entry
    }
    return out
}

function parseVerify(file: string, value: unknown): string[] {
    if (!isTable(value)) return fail(file, 'verify', 'a table')
    rejectUnknown(file, value, 'verify.', ['command'])
    const command = value.command
    if (typeof command === 'string' && command.trim() !== '')
        return ['sh', '-c', command]
    if (
        Array.isArray(command)
        && command.length > 0
        && command.every((part) => typeof part === 'string')
    )
        return command as string[]
    return fail(file, 'verify.command', 'a command line or a list of arguments')
}

export function parseRepoConfig(file: string, text: string): RepoConfig {
    const table = parseToml(file, text)
    rejectUnknown(file, table, '', [
        'tier',
        'policy',
        'security',
        'deps',
        'verify',
        'fix',
        ...REPO_SECTIONS,
    ])
    parseSections(file, table, 'repo')
    const config: RepoConfig = {
        policy: {},
        security: { allow: [], history: false },
        deps: {},
        fix: {},
    }
    if (table.verify !== undefined)
        config.verify = parseVerify(file, table.verify)
    if (table.fix !== undefined) config.fix = parseFixTable(file, table.fix)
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
    return parseGlobalFull(file, text).policy
}

export function parseGlobalFull(file: string, text: string): GlobalConfig {
    const table = parseToml(file, text)
    rejectUnknown(file, table, '', ['policy', 'fix', ...GLOBAL_SECTIONS])
    parseSections(file, table, 'global')
    const parsed =
        table.fix === undefined ?
            undefined
        :   parseFixTable(file, table.fix, true)
    return {
        policy:
            table.policy === undefined ?
                {}
            :   parsePolicyTable(file, table.policy),
        fix: table.fix === undefined ? {} : fixLimitsOnly(parsed),
        ...(parsed?.allowUnsandboxed === undefined ?
            {}
        :   { allowUnsandboxed: parsed.allowUnsandboxed }),
        ...(parsed?.flakeApps ? { flakeApps: parsed.flakeApps } : {}),
    }
}

function fixLimitsOnly(
    parsed: (Partial<FixLimits> & OwnerFix) | undefined,
): Partial<FixLimits> {
    const { allowUnsandboxed: _, flakeApps: __, ...limits } = parsed ?? {}
    return limits
}

const EMPTY_REPO: RepoConfig = {
    policy: {},
    security: { allow: [], history: false },
    deps: {},
    fix: {},
}

export type Configs = {
    global: GlobalConfig
    repo: RepoConfig
    ownerPolicy: Policy
    ownerMode: Mode | undefined
    overreach: string[]
}

function lowestMode(
    own: Mode | undefined,
    config: Mode | undefined,
): Mode | undefined {
    if (own === undefined || config === undefined) return own ?? config
    return MODES.indexOf(own) < MODES.indexOf(config) ? own : config
}

export async function loadConfigs(
    ctx: Ctx,
    app: App,
    configDirectory: string,
    defaults: (tier: Tier) => Partial<Policy> = tierDefaults,
): Promise<Configs> {
    const globalFile = join(configDirectory, 'config.toml')
    const globalText = await ctx.readFile(globalFile)
    const repoFile = join(app.path, '.maintain.toml')
    const repoText = await keepInside(ctx, app.path).readFile(repoFile)
    const global =
        globalText === null ?
            { policy: {}, fix: {} }
        :   parseGlobalFull(globalFile, globalText)
    const parsed =
        repoText === null ? EMPTY_REPO : parseRepoConfig(repoFile, repoText)
    const ownerPolicy: Policy = {
        ...DEFAULT_POLICY,
        ...defaults(app.tier),
        ...global.policy,
        ...app.policy,
    }
    const ownerMode = lowestMode(app.policy.mode, global.policy.mode)
    if (ownerMode) ownerPolicy.mode = ownerMode
    const policy = clampPolicy(ownerPolicy, ownerMode, parsed.policy)
    const fix = clampFix({ ...DEFAULT_FIX_LIMITS, ...global.fix }, parsed.fix)
    const deps = clampDeps(DEFAULT_DEPS, parsed.deps)
    return {
        global,
        repo: {
            ...parsed,
            policy: policy.value,
            fix: fix.value,
            deps: deps.value,
        },
        ownerPolicy,
        ownerMode,
        overreach: [...policy.overreach, ...fix.overreach, ...deps.overreach],
    }
}

export async function resolvePolicy(
    ctx: Ctx,
    app: App,
    configDirectory: string,
    defaults: (tier: Tier) => Partial<Policy> = tierDefaults,
): Promise<{
    policy: Policy
    tier: Tier
    modeChosen: boolean
    overreach: string[]
}> {
    const { repo, ownerPolicy, ownerMode, overreach } = await loadConfigs(
        ctx,
        app,
        configDirectory,
        defaults,
    )
    const mode = repo.policy.mode ?? ownerMode ?? DEFAULT_POLICY.mode
    return {
        policy: {
            ...ownerPolicy,
            ...repo.policy,
            mode,
            freedom:
                mode === 'auto' && app.freedom === 'everything' ?
                    'everything'
                :   freedomOfMode(mode),
        },
        tier: repo.tier ?? app.tier,
        modeChosen: ownerMode !== undefined,
        overreach,
    }
}

export async function ownerFix(
    ctx: Ctx,
    configDirectory: string,
): Promise<OwnerFix> {
    const file = join(configDirectory, 'config.toml')
    const text = await ctx.readFile(file)
    return text === null ? {} : parseGlobalFull(file, text)
}

export async function resolveFixLimits(
    ctx: Ctx,
    app: App,
    configDirectory: string,
): Promise<FixLimits> {
    const { global, repo } = await loadConfigs(ctx, app, configDirectory)
    return { ...DEFAULT_FIX_LIMITS, ...global.fix, ...repo.fix }
}

export async function resolveDepsConfig(
    ctx: Ctx,
    app: App,
): Promise<DepsConfig> {
    const file = join(app.path, '.maintain.toml')
    const text = await ctx.readFile(file)
    const repo = text === null ? null : parseRepoConfig(file, text)
    return {
        ...DEFAULT_DEPS,
        ...clampDeps(DEFAULT_DEPS, repo?.deps ?? {}).value,
    }
}
