import type { Ctx } from '../core/ctx.ts'
import { type JsonSchema, validate } from './schema.ts'

export type AgentRequest = {
    cwd: string
    prompt: string
    schema: JsonSchema
    budgetUsd: number
    timeoutMs: number
    allowedTools: string[]
    model: string
    bin?: string
    graceMs?: number
}

export type AgentResult<T> = {
    ok: boolean
    structured: T | null
    costUsd: number
    sessionId: string | null
    permissionDenials: unknown[]
    limited: boolean
    limitResetAt: string | null
    error: string | null
    raw: string
}

const ENV_ALLOW = [
    'PATH',
    'HOME',
    'CLAUDE_CONFIG_DIR',
    'LANG',
    'LC_ALL',
    'TMPDIR',
]

export function agentEnv(
    source: Record<string, string | undefined>,
): Record<string, string> {
    const env: Record<string, string> = { CI: '1' }
    for (const key of ENV_ALLOW) {
        const value = source[key]
        if (value !== undefined) env[key] = value
    }
    return env
}

const NEVER_TOOLS = [
    'Bash',
    'WebFetch',
    'WebSearch',
    'NotebookEdit',
    'Edit(./.git/**)',
    'Write(./.git/**)',
    'Edit(./**/.git/**)',
    'Write(./**/.git/**)',
]

export const AGENT_TOOLS = [
    'Read(./**)',
    'Edit(./**)',
    'Write(./**)',
    'Glob(./**)',
    'Grep(./**)',
]

const toolNames = (rules: string[]): string =>
    [...new Set(rules.map((rule) => rule.replace(/\(.*$/, '')))].join(',')

export function agentArgs(request: AgentRequest): string[] {
    return [
        '-p',
        request.prompt,
        '--output-format',
        'json',
        '--json-schema',
        JSON.stringify(request.schema),
        '--permission-mode',
        'dontAsk',
        '--permission-prompts',
        'none',
        '--tools',
        toolNames(request.allowedTools),
        '--allowedTools',
        ...request.allowedTools,
        '--disallowedTools',
        ...NEVER_TOOLS,
        '--max-budget-usd',
        String(request.budgetUsd),
        '--model',
        request.model,
        '--no-session-persistence',
        '--strict-mcp-config',
        '--safe-mode',
    ]
}

const LIMIT =
    /usage limit|session limit|rate.?limit|limit reached|hit your .*limit|too many requests|\b429\b|overloaded/i

export function parseReset(text: string, now: Date): string | null {
    const epoch = /\|(\d{10})\b/.exec(text)
    if (epoch) return new Date(Number(epoch[1]) * 1000).toISOString()
    const clock = /resets?\s+(?:at\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)?/i.exec(
        text,
    )
    if (!clock) return null
    let hour = Number(clock[1])
    const meridiem = clock[3]?.toLowerCase()
    if (meridiem === 'pm' && hour < 12) hour += 12
    if (meridiem === 'am' && hour === 12) hour = 0
    const at = new Date(now)
    at.setHours(hour, Number(clock[2] ?? 0), 0, 0)
    if (at <= now) at.setDate(at.getDate() + 1)
    return at.toISOString()
}

type Raw = {
    is_error?: boolean
    result?: string
    session_id?: string
    total_cost_usd?: number
    permission_denials?: unknown[]
    structured_output?: unknown
    api_error_status?: number | null
}

export async function runAgent<T>(
    ctx: Ctx,
    request: AgentRequest,
    sourceEnv: Record<string, string | undefined> = process.env,
): Promise<AgentResult<T>> {
    const result = await ctx.exec(request.bin ?? 'claude', agentArgs(request), {
        cwd: request.cwd,
        env: agentEnv(sourceEnv),
        cleanEnv: true,
        group: true,
        timeoutMs: request.timeoutMs,
        graceMs: request.graceMs ?? 10_000,
    })
    const out: AgentResult<T> = {
        ok: false,
        structured: null,
        costUsd: 0,
        sessionId: null,
        permissionDenials: [],
        limited: false,
        limitResetAt: null,
        error: null,
        raw: result.stdout,
    }
    if (result.missing) {
        out.error = `${result.missing} is not installed`
        return out
    }
    if (result.timedOut) {
        out.error = `the agent did not finish within ${Math.max(1, Math.round(request.timeoutMs / 1000))} s and was stopped`
        return out
    }
    let parsed: Raw | null = null
    try {
        parsed = JSON.parse(result.stdout) as Raw
    } catch {}
    const text = `${parsed?.result ?? ''}\n${result.stderr}\n${result.stdout.slice(0, 2000)}`
    if (
        parsed?.api_error_status === 429
        || ((parsed?.is_error || result.code !== 0) && LIMIT.test(text))
    ) {
        out.limited = true
        out.limitResetAt = parseReset(text, ctx.now())
        out.error = 'the Claude usage or rate limit was reached'
        out.costUsd = parsed?.total_cost_usd ?? 0
        return out
    }
    if (!parsed) {
        out.error = `the agent printed no JSON (exit ${result.code}): ${result.stderr.trim().slice(0, 300)}`
        return out
    }
    out.costUsd = parsed.total_cost_usd ?? 0
    out.sessionId = parsed.session_id ?? null
    out.permissionDenials = parsed.permission_denials ?? []
    if (parsed.is_error || result.code !== 0) {
        out.error = `the agent failed (exit ${result.code}): ${(parsed.result ?? '').slice(0, 300)}`
        return out
    }
    const problem =
        parsed.structured_output === undefined ?
            'the run ended without structured output'
        :   validate(request.schema, parsed.structured_output)
    if (problem) {
        out.error = `invalid agent answer: ${problem}`
        return out
    }
    out.ok = true
    out.structured = parsed.structured_output as T
    return out
}

export function render(
    template: string,
    values: Record<string, string>,
): string {
    return template.replace(
        /\{\{(\w+)\}\}/g,
        (_, key: string) => values[key] ?? '',
    )
}
