import { createHash } from 'node:crypto'
import { basename, dirname } from 'node:path'
import { ConfigError } from '../core/errors.ts'
import { parseDuration } from '../core/settings.ts'
import { fail, parseToml, rejectUnknown } from '../core/toml.ts'
import { TIERS, type Tier } from '../core/types.ts'
import {
    type AgentJob,
    type CheckJob,
    type Job,
    MIN_AGENT_EVERY_MS,
} from './types.ts'

const COMMON_KEYS = ['kind', 'every', 'apps', 'tier'] as const
export const CHECK_KEYS = [
    ...COMMON_KEYS,
    'run',
    'cwd',
    'timeout',
    'network',
    'fix',
    'fixPaths',
] as const
export const AGENT_KEYS = [
    ...COMMON_KEYS,
    'prompt',
    'paths',
    'budgetUsdPerRun',
    'model',
] as const

const NAME = /^[a-z0-9][a-z0-9_-]{0,39}$/
const MAX_TIMEOUT_MS = 60 * 60_000
const DEFAULT_TIMEOUT_MS = 5 * 60_000

export function sha256(text: string): string {
    return createHash('sha256').update(text).digest('hex')
}

export function jobNameOf(file: string): string {
    return basename(file).replace(/\.toml$/, '')
}

function stringList(
    file: string,
    key: string,
    value: unknown,
    what: string,
): string[] {
    if (
        !Array.isArray(value)
        || value.length === 0
        || !value.every((v) => typeof v === 'string' && v !== '')
    )
        return fail(file, key, what)
    return value as string[]
}

function relative(file: string, key: string, value: unknown): string {
    if (typeof value !== 'string' || value === '')
        return fail(file, key, 'a file name beside the job file')
    if (value.startsWith('/') || value.split('/').includes('..'))
        return fail(
            file,
            key,
            'a file name beside the job file, not a path out of it',
        )
    return value
}

export type ParseOptions = {
    file: string
    text: string
    source: 'global' | 'repo'
    hash?: string
}

export function parseJob(options: ParseOptions): Job {
    const { file, text, source } = options
    const name = jobNameOf(file)
    if (!NAME.test(name))
        throw new ConfigError(
            `${file}: the job name "${name}" must be lowercase letters, digits, - or _, 40 characters at most`,
        )
    const table = parseToml(file, text)
    const kind = table.kind
    if (kind !== 'check' && kind !== 'agent')
        return fail(file, 'kind', '"check" or "agent"')
    rejectUnknown(file, table, '', kind === 'check' ? CHECK_KEYS : AGENT_KEYS)
    if (table.every === undefined)
        return fail(file, 'every', 'set, like "6h" or "1d"')
    const every = parseDuration(file, 'every', table.every)
    let apps: string[] | null = null
    let tier: Tier | null = null
    if (source === 'repo') {
        if (table.apps !== undefined || table.tier !== undefined)
            throw new ConfigError(
                `${file}: a job from a repo runs on that repo only: remove apps and tier`,
            )
    } else {
        if (table.apps !== undefined && table.tier !== undefined)
            throw new ConfigError(`${file}: set apps or tier, not both`)
        if (table.apps !== undefined)
            apps = stringList(file, 'apps', table.apps, 'a list of app names')
        else if (table.tier !== undefined) {
            if (!TIERS.includes(table.tier as Tier))
                return fail(file, 'tier', `one of ${TIERS.join(', ')}`)
            tier = table.tier as Tier
        } else
            throw new ConfigError(
                `${file}: apps or tier is missing: say which apps the job runs on`,
            )
    }
    const base = {
        name,
        source,
        file,
        dir: dirname(file),
        hash: options.hash ?? sha256(text),
        every,
        apps,
        tier,
    }
    if (kind === 'check') return parseCheck(file, table, base)
    return parseAgent(file, table, base)
}

type Common = {
    name: string
    source: 'global' | 'repo'
    file: string
    dir: string
    hash: string
    every: number
    apps: string[] | null
    tier: Tier | null
}

function parseCheck(
    file: string,
    table: Record<string, unknown>,
    base: Common,
): CheckJob {
    if (typeof table.run === 'string')
        throw new ConfigError(
            `${file}: run must be a list like ["cmd", "arg"], never a shell string`,
        )
    const run = stringList(file, 'run', table.run, 'a list like ["cmd", "arg"]')
    const cwd = table.cwd ?? 'repo'
    if (cwd !== 'repo' && cwd !== 'none')
        return fail(file, 'cwd', '"repo" or "none"')
    const timeoutMs =
        table.timeout === undefined ?
            DEFAULT_TIMEOUT_MS
        :   parseDuration(file, 'timeout', table.timeout)
    if (timeoutMs > MAX_TIMEOUT_MS) return fail(file, 'timeout', '1h at most')
    const network = table.network ?? false
    if (typeof network !== 'boolean')
        return fail(file, 'network', 'true or false')
    let fix: string[] | null = null
    let fixPaths: string[] = []
    if (table.fix !== undefined) {
        if (typeof table.fix === 'string')
            throw new ConfigError(
                `${file}: fix must be a list like ["cmd", "arg"], never a shell string`,
            )
        fix = stringList(file, 'fix', table.fix, 'a list like ["cmd", "arg"]')
        if (cwd === 'none')
            throw new ConfigError(
                `${file}: a job with cwd = "none" has no repo to fix`,
            )
        if (table.fixPaths === undefined)
            throw new ConfigError(
                `${file}: fixPaths is missing: list the files the fix may change, like ["package.json"]`,
            )
        fixPaths = stringList(
            file,
            'fixPaths',
            table.fixPaths,
            'a list of file globs the fix may change',
        )
    } else if (table.fixPaths !== undefined)
        throw new ConfigError(`${file}: fixPaths needs a fix`)
    return {
        ...base,
        kind: 'check',
        run,
        cwd,
        timeoutMs,
        network,
        fix,
        fixPaths,
    }
}

function parseAgent(
    file: string,
    table: Record<string, unknown>,
    base: Common,
): AgentJob {
    if (base.every < MIN_AGENT_EVERY_MS)
        return fail(file, 'every', '1d or more for an agent job')
    const prompt = relative(file, 'prompt', table.prompt)
    const paths = stringList(
        file,
        'paths',
        table.paths,
        'a list of file globs the agent may report on, like ["src/**"]',
    )
    const budget = table.budgetUsdPerRun ?? 1
    if (typeof budget !== 'number' || !(budget > 0) || budget > 20)
        return fail(
            file,
            'budgetUsdPerRun',
            'a number of dollars above 0, 20 at most',
        )
    const model = table.model ?? 'sonnet'
    if (typeof model !== 'string' || model === '')
        return fail(file, 'model', 'a model name like "sonnet"')
    return {
        ...base,
        kind: 'agent',
        prompt,
        paths,
        budgetUsdPerRun: budget,
        model,
    }
}

export function expandArg(arg: string, job: { dir: string }): string {
    return arg.replaceAll('{dir}', job.dir)
}
