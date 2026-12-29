import { tmpdir } from 'node:os'
import { relative } from 'node:path'
import type { Ctx, ExecResult } from '../core/ctx.ts'
import { rememberSecret, scrubbing } from '../core/scrub.ts'
import { claudeHands } from './hands-flags.ts'
import type {
    DoneEvent,
    Engine,
    EngineEvent,
    EngineStatus,
    LimitWindow,
    RunRequest,
    Tokens,
    WindowReading,
} from './engine.ts'
import { ranCommand } from './engine.ts'
import { validate } from './schema.ts'
import {
    DONE,
    LIMIT,
    type SourceEnv,
    allowedEnv,
    execLines,
    parseLine,
    stopped,
} from './stream.ts'

export type ClaudeSecrets = { apiKey?: string; setupToken?: string }

export const CLAUDE_ENV = [
    'PATH',
    'HOME',
    'CLAUDE_CONFIG_DIR',
    'LANG',
    'LC_ALL',
    'TMPDIR',
]

export function agentEnv(
    source: SourceEnv,
    secrets: ClaudeSecrets = {},
): Record<string, string> {
    return {
        CI: '1',
        ...allowedEnv(source, CLAUDE_ENV),
        ...(secrets.apiKey ? { ANTHROPIC_API_KEY: secrets.apiKey } : {}),
        ...(secrets.setupToken ?
            { CLAUDE_CODE_OAUTH_TOKEN: secrets.setupToken }
        :   {}),
    }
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

function ownTools(request: RunRequest): string[] {
    if (request.access === 'shell' && request.hands)
        return claudeHands(request.hands).args
    const tools = request.access === 'read' ? READ_TOOLS : EDIT_TOOLS
    return [
        '--tools',
        toolNames(tools),
        '--allowedTools',
        ...tools,
        '--disallowedTools',
        ...NEVER_TOOLS,
        '--strict-mcp-config',
        '--safe-mode',
    ]
}

export function agentArgs(request: RunRequest): string[] {
    return [
        '-p',
        request.prompt,
        '--output-format',
        'stream-json',
        '--verbose',
        '--json-schema',
        JSON.stringify(request.schema),
        '--permission-mode',
        'dontAsk',
        '--permission-prompts',
        'none',
        '--max-budget-usd',
        String(request.budgetUsd),
        '--model',
        request.model,
        ...(request.resume ? ['--resume', request.resume] : []),
        ...(request.access === 'read' ? ['--no-session-persistence'] : []),
        ...ownTools(request),
    ]
}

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

type Block = {
    type: string
    text?: string
    name?: string
    input?: Record<string, unknown>
    id?: string
    tool_use_id?: string
    content?: string | { type: string; text?: string }[]
}

type Window = { utilization?: number; resetsAt?: number; status?: string }

type Line = {
    type?: string
    subtype?: string
    session_id?: string
    error?: string
    message?: { content?: Block[] | string }
    rate_limit_info?: Window & {
        rateLimitType?: string
        unifiedWindows?: Record<string, Window>
    }
    is_error?: boolean
    result?: string
    total_cost_usd?: number
    permission_denials?: unknown[]
    structured_output?: unknown
    startup_failure_reason?: string
    usage?: {
        input_tokens?: number
        output_tokens?: number
        cache_read_input_tokens?: number
        cache_creation_input_tokens?: number
    }
    api_error_status?: number | null
}

const tokensOf = (line: Line | null): Tokens | null =>
    line?.usage ?
        {
            input:
                (line.usage.input_tokens ?? 0)
                + (line.usage.cache_creation_input_tokens ?? 0),
            output: line.usage.output_tokens ?? 0,
            cached: line.usage.cache_read_input_tokens ?? 0,
        }
    :   null

const WINDOWS: Record<string, LimitWindow> = {
    five_hour: 'short',
    seven_day: 'week',
}

function limitEvents(
    info: NonNullable<Line['rate_limit_info']>,
): EngineEvent[] {
    const windows = info.unifiedWindows ?? {
        [info.rateLimitType ?? '']: info,
    }
    const events = Object.entries(windows).flatMap(([name, w]) => {
        const window = WINDOWS[name]
        if (!window) return []
        return [
            {
                type: 'limit' as const,
                reached: w.status === 'rejected',
                window,
                usedPercent:
                    w.utilization === undefined ?
                        null
                    :   Math.round(w.utilization * 100),
                resetsAt: epoch(w.resetsAt),
            },
        ]
    })
    if (info.status !== 'rejected' || events.some((e) => e.reached))
        return events
    return [
        ...events,
        {
            type: 'limit',
            reached: true,
            window: WINDOWS[info.rateLimitType ?? ''] ?? null,
            usedPercent: null,
            resetsAt: epoch(info.resetsAt),
        },
    ]
}

const epoch = (seconds: number | undefined): string | null =>
    seconds ? new Date(seconds * 1000).toISOString() : null

const targetOf = (
    input: Record<string, unknown>,
    cwd: string,
): string | null => {
    const path = input.file_path ?? input.path
    if (typeof path === 'string')
        return path.startsWith('/') ? relative(cwd, path) : path
    const other = input.command ?? input.pattern ?? input.url
    return typeof other === 'string' ? other : null
}

const textOf = (content: Block['content']): string =>
    typeof content === 'string' ? content : (
        (content ?? []).map((block) => block.text ?? '').join('')
    )

// `running` holds the commands still waiting for their answer.
function blockEvents(
    line: Line,
    cwd: string,
    running: Map<string, string>,
): EngineEvent[] {
    const content = line.message?.content
    if (line.type === 'user' && Array.isArray(content))
        return content.flatMap((block) => {
            const command = running.get(block.tool_use_id ?? '')
            return command === undefined ?
                    []
                :   ranCommand(command, textOf(block.content))
        })
    if (line.type !== 'assistant' || !Array.isArray(content)) return []
    return content.flatMap((block): EngineEvent[] => {
        if (block.type === 'text' && block.text && !line.error)
            return [{ type: 'say', text: block.text }]
        if (block.type !== 'tool_use' || block.name === 'StructuredOutput')
            return []
        const command = block.input?.command
        if (/^mcp__\w+?__run$/.test(block.name ?? ''))
            if (block.id && typeof command === 'string')
                running.set(block.id, command)
        return [
            {
                type: 'tool',
                name: block.name ?? '',
                target: targetOf(block.input ?? {}, cwd),
            },
        ]
    })
}

const REFUSED = new Set([
    'authentication_failed',
    'billing_error',
    'oauth_org_not_allowed',
])

async function* runClaude(
    ctx: Ctx,
    request: RunRequest,
    env: Record<string, string>,
): AsyncGenerator<EngineEvent> {
    if (request.access === 'shell' && !request.hands) {
        yield { ...DONE, error: 'there is no safe place to run commands' }
        return
    }
    const stream = execLines(ctx, request.bin ?? 'claude', agentArgs(request), {
        cwd: request.cwd,
        env: {
            ...env,
            ...(request.hands ? claudeHands(request.hands).env : {}),
        },
        cleanEnv: true,
        group: true,
        timeoutMs: request.timeoutMs,
        graceMs: request.graceMs ?? 10_000,
        ...(request.signal ? { signal: request.signal } : {}),
    })
    let sessionId: string | null = null
    let last: Line | null = null
    let lastText = ''
    let refused = false
    const running = new Map<string, string>()
    let next = await stream.next()
    for (; !next.done; next = await stream.next()) {
        request.onRaw?.(next.value)
        const line = parseLine<Line>(next.value)
        if (!line) continue
        if (line.type === 'result') {
            last = line
            lastText = next.value
            continue
        }
        if (line.type === 'system' && line.subtype === 'init') {
            sessionId = line.session_id ?? null
            yield { type: 'started', sessionId }
        }
        // A retry that then works says the same error, on a `system` line.
        if (line.type === 'assistant' && REFUSED.has(line.error ?? ''))
            refused = true
        if (line.type === 'rate_limit_event' && line.rate_limit_info)
            yield* limitEvents(line.rate_limit_info)
        yield* blockEvents(line, request.cwd, running)
    }
    const result = next.value
    const done: DoneEvent = {
        ...DONE,
        raw: lastText || result.stdout,
        sessionId: last?.session_id ?? sessionId,
        costUsd: last?.total_cost_usd ?? null,
        tokens: tokensOf(last),
        denials: last?.permission_denials ?? [],
    }
    const why = stopped(request, result)
    if (why) {
        yield { ...done, error: why }
        return
    }
    if (last?.startup_failure_reason === 'resume_target_not_found') {
        yield {
            ...done,
            sessionId: null,
            failure: 'no-session',
            error: 'the earlier session is gone',
        }
        return
    }
    const failed = !last || last.is_error === true || result.code !== 0
    if (refused && failed) {
        yield {
            ...done,
            failure: 'signed-out',
            error: 'Claude refused the sign-in',
        }
        return
    }
    const text = `${last?.result ?? ''}\n${result.stderr}\n${last ? '' : result.stdout.slice(0, 2000)}`
    if (last?.api_error_status === 429 || (failed && LIMIT.test(text))) {
        yield {
            type: 'limit',
            reached: true,
            window: null,
            usedPercent: null,
            resetsAt: parseReset(text, ctx.now()),
        }
        yield { ...done, error: 'the Claude usage or rate limit was reached' }
        return
    }
    if (!last) {
        yield {
            ...done,
            error: `the agent gave no answer (exit ${result.code}): ${result.stderr.trim().slice(0, 300)}`,
        }
        return
    }
    if (failed) {
        yield {
            ...done,
            error: `the agent failed (exit ${result.code}): ${(last.result ?? '').slice(0, 300)}`,
        }
        return
    }
    const problem =
        last.structured_output === undefined ?
            'the run ended without structured output'
        :   validate(request.schema, last.structured_output)
    yield problem ?
        { ...done, error: `invalid agent answer: ${problem}` }
    :   { ...done, ok: true, answer: last.structured_output }
}

const LOGIN = 'claude auth login'

const MONTHS = 'JanFebMarAprMayJunJulAugSepOctNovDec'

const USAGE =
    /^Current (session|week \(all models\)): (\d+(?:\.\d+)?)% used(.*)$/gm

const RESET =
    /resets (?:([A-Z][a-z]{2}) (\d{1,2}),? (?:at )?)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)/i

function usageReset(text: string, now: Date): string | null {
    const found = RESET.exec(text)
    if (!found) return null
    const [, month, day, hour, minute, meridiem] = found
    const at = new Date(now)
    if (month) at.setMonth(MONTHS.indexOf(month) / 3, Number(day))
    at.setHours(
        (Number(hour) % 12) + (meridiem?.toLowerCase() === 'pm' ? 12 : 0),
        Number(minute ?? 0),
        0,
        0,
    )
    if (at <= now) {
        if (month) at.setFullYear(at.getFullYear() + 1)
        else at.setDate(at.getDate() + 1)
    }
    return at.toISOString()
}

export function parseUsage(text: string, now: Date): WindowReading[] {
    return [...text.matchAll(USAGE)].map((found) => ({
        window: found[1] === 'session' ? 'short' : 'week',
        usedPercent: Number(found[2]),
        resetsAt: usageReset(found[3] ?? '', now),
    }))
}

async function usageOfClaude(
    ctx: Ctx,
    bin: string,
    env: Record<string, string>,
): Promise<WindowReading[]> {
    const result = await ctx.exec(
        bin,
        [
            '-p',
            '/usage',
            '--output-format',
            'json',
            '--no-session-persistence',
            '--strict-mcp-config',
            '--safe-mode',
        ],
        { env, cleanEnv: true, timeoutMs: 30_000 },
    )
    const line = parseLine<Line>(result.stdout.trim())
    return parseUsage(line?.result ?? '', ctx.now())
}

type Auth = {
    loggedIn?: boolean
    authMethod?: string
    apiKeySource?: string
    subscriptionType?: string
    email?: string
    loginExpiresAt?: string
}

async function overridden(
    billing: 'plan' | 'key',
    method: string | undefined,
    probe: Probe,
    env: Record<string, string>,
): Promise<string | null> {
    const token = method === 'oauth_token'
    if (billing !== 'key' && !token) return null
    const {
        ANTHROPIC_API_KEY: _key,
        CLAUDE_CODE_OAUTH_TOKEN: _token,
        ...bare
    } = env
    const stored = await probe(['auth', 'status'], bare)
    if (stored?.code !== 0) return null
    return token ?
            'The setup token is used, not the sign-in on this computer.'
        :   'Your API key pays for this, not your plan.'
}

type Probe = (
    args: string[],
    env?: Record<string, string>,
) => Promise<ExecResult | null>

async function statusOfClaude(
    ctx: Ctx,
    bin: string,
    env: Record<string, string>,
): Promise<EngineStatus> {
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
    const probe: Probe = (args, using = env) =>
        ctx
            .exec(bin, args, {
                cwd: tmpdir(),
                env: using,
                cleanEnv: true,
                timeoutMs: 15_000,
            })
            .then((r) => (r.missing ? null : r))
            .catch(() => null)
    const version = await probe(['--version'])
    if (!version || version.code !== 0)
        return {
            ...status,
            problem: {
                sentence: 'Claude Code is not installed on this computer.',
                command: 'curl -fsSL https://claude.ai/install.sh | bash',
            },
        }
    status.installed = true
    status.version = /\d+\.\d+\.\d+/.exec(version.stdout)?.[0] ?? null
    const auth = await probe(['auth', 'status'])
    let said: Auth = {}
    try {
        said = JSON.parse(auth?.stdout ?? '') as Auth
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
    const billing = /key/i.test(said.authMethod ?? '') ? 'key' : 'plan'
    const note = await overridden(billing, said.authMethod, probe, env)
    return {
        ...(note ? { note } : {}),
        ...status,
        account: said.email ?? null,
        plan: said.subscriptionType ?? null,
        expiresAt: said.loginExpiresAt ?? null,
        billing,
    }
}

export function claudeEngine(
    ctx: Ctx,
    options: {
        bin?: string
        sourceEnv?: SourceEnv
        secrets?: ClaudeSecrets
    } = {},
): Engine {
    const safe = scrubbing(ctx)
    rememberSecret(options.secrets?.apiKey)
    rememberSecret(options.secrets?.setupToken)

    const env = () =>
        agentEnv(options.sourceEnv ?? process.env, options.secrets)
    return {
        id: 'claude',
        run: (request) => {
            rememberSecret(request.hands?.key)
            return runClaude(safe, { bin: options.bin, ...request }, env())
        },
        status: () => statusOfClaude(safe, options.bin ?? 'claude', env()),
        allowance: () => usageOfClaude(safe, options.bin ?? 'claude', env()),
    }
}
