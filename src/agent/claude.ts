import type { Ctx } from '../core/ctx.ts'
import type {
    DoneEvent,
    Engine,
    EngineEvent,
    EngineStatus,
    RunRequest,
    Tokens,
} from './engine.ts'
import { validate } from './schema.ts'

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

const READ_TOOLS = ['Read(./**)', 'Glob(./**)', 'Grep(./**)']

const EDIT_TOOLS = [
    'Read(./**)',
    'Edit(./**)',
    'Write(./**)',
    'Glob(./**)',
    'Grep(./**)',
]

const toolNames = (rules: string[]): string =>
    [...new Set(rules.map((rule) => rule.replace(/\(.*$/, '')))].join(',')

export function agentArgs(request: RunRequest): string[] {
    const tools = request.access === 'read' ? READ_TOOLS : EDIT_TOOLS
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
        toolNames(tools),
        '--allowedTools',
        ...tools,
        '--disallowedTools',
        ...NEVER_TOOLS,
        '--max-budget-usd',
        String(request.budgetUsd),
        '--model',
        request.model,
        ...(request.resume ? ['--resume', request.resume] : []),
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
    usage?: {
        input_tokens?: number
        output_tokens?: number
        cache_read_input_tokens?: number
        cache_creation_input_tokens?: number
    }
    api_error_status?: number | null
}

const tokensOf = (raw: Raw | null): Tokens | null =>
    raw?.usage ?
        {
            input:
                (raw.usage.input_tokens ?? 0)
                + (raw.usage.cache_creation_input_tokens ?? 0),
            output: raw.usage.output_tokens ?? 0,
            cached: raw.usage.cache_read_input_tokens ?? 0,
        }
    :   null

const DONE: DoneEvent = {
    type: 'done',
    ok: false,
    answer: null,
    costUsd: null,
    tokens: null,
    sessionId: null,
    denials: [],
    error: null,
    raw: '',
}

type SourceEnv = Record<string, string | undefined>

async function* runClaude(
    ctx: Ctx,
    request: RunRequest,
    sourceEnv: SourceEnv,
): AsyncGenerator<EngineEvent> {
    if (request.access === 'shell') {
        yield { ...DONE, error: 'Claude cannot run commands here yet' }
        return
    }
    const result = await ctx.exec(request.bin ?? 'claude', agentArgs(request), {
        cwd: request.cwd,
        env: agentEnv(sourceEnv),
        cleanEnv: true,
        group: true,
        timeoutMs: request.timeoutMs,
        graceMs: request.graceMs ?? 10_000,
        ...(request.signal ? { signal: request.signal } : {}),
    })
    const base: DoneEvent = { ...DONE, raw: result.stdout }
    if (result.missing) {
        yield { ...base, error: `${result.missing} is not installed` }
        return
    }
    if (request.signal?.aborted) {
        yield { ...base, error: 'the agent was stopped' }
        return
    }
    if (result.timedOut) {
        yield {
            ...base,
            error: `the agent did not finish within ${Math.max(1, Math.round(request.timeoutMs / 1000))} s and was stopped`,
        }
        return
    }
    let parsed: Raw | null = null
    try {
        parsed = JSON.parse(result.stdout) as Raw
    } catch {}
    const costUsd = parsed?.total_cost_usd ?? 0
    const tokens = tokensOf(parsed)
    const text = `${parsed?.result ?? ''}\n${result.stderr}\n${result.stdout.slice(0, 2000)}`
    if (
        parsed?.api_error_status === 429
        || ((parsed?.is_error || result.code !== 0) && LIMIT.test(text))
    ) {
        yield {
            type: 'limit',
            reached: true,
            window: null,
            usedPercent: null,
            resetsAt: parseReset(text, ctx.now()),
        }
        yield {
            ...base,
            costUsd,
            tokens,
            error: 'the Claude usage or rate limit was reached',
        }
        return
    }
    if (!parsed) {
        yield {
            ...base,
            error: `the agent printed no JSON (exit ${result.code}): ${result.stderr.trim().slice(0, 300)}`,
        }
        return
    }
    const sessionId = parsed.session_id ?? null
    yield { type: 'started', sessionId }
    const done: DoneEvent = {
        ...base,
        costUsd,
        tokens,
        sessionId,
        denials: parsed.permission_denials ?? [],
    }
    if (parsed.is_error || result.code !== 0) {
        yield {
            ...done,
            error: `the agent failed (exit ${result.code}): ${(parsed.result ?? '').slice(0, 300)}`,
        }
        return
    }
    const problem =
        parsed.structured_output === undefined ?
            'the run ended without structured output'
        :   validate(request.schema, parsed.structured_output)
    yield problem ?
        { ...done, error: `invalid agent answer: ${problem}` }
    :   { ...done, ok: true, answer: parsed.structured_output }
}

const LOGIN = 'claude auth login'

async function statusOfClaude(ctx: Ctx, bin: string): Promise<EngineStatus> {
    const status: EngineStatus = {
        engine: 'claude',
        installed: false,
        version: null,
        signedIn: false,
        account: null,
        plan: null,
        billing: null,
        models: ['haiku', 'sonnet', 'opus'],
        expiresAt: null,
        problem: null,
    }
    const probe = (args: string[]) =>
        ctx
            .exec(bin, args, { timeoutMs: 15_000 })
            .then((r) => (r.missing ? null : r))
            .catch(() => null)
    const version = await probe(['--version'])
    if (!version || version.code !== 0)
        return {
            ...status,
            problem: {
                sentence: 'Claude Code is not installed on this computer.',
                command: null,
            },
        }
    status.installed = true
    status.version = /\d+\.\d+\.\d+/.exec(version.stdout)?.[0] ?? null
    const auth = await probe(['auth', 'status'])
    let said: {
        loggedIn?: boolean
        authMethod?: string
        subscriptionType?: string
        email?: string
    } = {}
    try {
        said = JSON.parse(auth?.stdout ?? '') as typeof said
    } catch {}
    status.signedIn = said.loggedIn ?? auth?.code === 0
    if (!status.signedIn)
        return {
            ...status,
            problem: {
                sentence: 'Claude Code is installed but not signed in.',
                command: LOGIN,
            },
        }
    return {
        ...status,
        account: said.email ?? null,
        plan: said.subscriptionType ?? null,
        billing: /key/i.test(said.authMethod ?? '') ? 'key' : 'plan',
    }
}

export function claudeEngine(
    ctx: Ctx,
    options: { bin?: string; sourceEnv?: SourceEnv } = {},
): Engine {
    return {
        id: 'claude',
        run: (request) =>
            runClaude(
                ctx,
                { bin: options.bin, ...request },
                options.sourceEnv ?? process.env,
            ),
        status: () => statusOfClaude(ctx, options.bin ?? 'claude'),
    }
}
