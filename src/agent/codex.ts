import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { mkdtempSync, rmSync, writeFileSync } from '../core/disk.ts'
import type { Ctx } from '../core/ctx.ts'
import type {
    DoneEvent,
    Engine,
    EngineEvent,
    EngineStatus,
    RunRequest,
    Tokens,
    WindowReading,
} from './engine.ts'
import { ranCommand } from './engine.ts'
import {
    type CodexOwn,
    codexHands,
    codexOwn,
    serversOff,
} from './hands-flags.ts'
import { rememberSecret, scrubbing } from '../core/scrub.ts'
import { type JsonSchema, validate } from './schema.ts'
import {
    DONE,
    LIMIT,
    type SourceEnv,
    allowedEnv,
    execLines,
    parseLine,
    stopped,
} from './stream.ts'

export type CodexSecrets = { apiKey?: string }

export const CODEX_ENV = [
    'PATH',
    'HOME',
    'CODEX_HOME',
    'LANG',
    'LC_ALL',
    'TMPDIR',
]

export function codexEnv(
    source: SourceEnv,
    secrets: CodexSecrets = {},
): Record<string, string> {
    return {
        CI: '1',
        ...allowedEnv(source, CODEX_ENV),
        ...(secrets.apiKey ? { CODEX_API_KEY: secrets.apiKey } : {}),
    }
}

const MODELS: Record<string, string> = {
    haiku: 'gpt-6-luna',
    sonnet: 'gpt-6.2-sol',
    opus: 'gpt-6.3-astra',
}

export const codexModel = (model: string): string => MODELS[model] ?? model

// $ per million tokens: input, cached input, output (developers.openai.com, December 2026).
const PRICES: Record<string, [number, number, number]> = {
    'gpt-6-luna': [0.1, 0.01, 0.5],
    'gpt-6.2-sol': [2, 0.1, 10],
    'gpt-6.3-astra': [8, 0.4, 40],
}

function costOf(model: string, tokens: Tokens): number {
    // An unlisted model counts at the dearest price, so a key's daily limit still holds.
    const [input, cached, output] = PRICES[model] ?? PRICES['gpt-6.3-astra']!
    return (
        (tokens.input * input + tokens.cached * cached + tokens.output * output)
        / 1_000_000
    )
}

const FEATURES_OFF = [
    'apps',
    'plugins',
    'multi_agent',
    'view_image',
    'image_generation',
    'tool_suggest',
    'browser_use',
    'computer_use',
    'goals',
    'sleep_tool',
    'hooks',
]

// `-s read-only` would leave the whole disk readable, the sign-in file included.
const sandbox = (write: boolean): string[] => [
    'approval_policy="never"',
    'default_permissions="maintain"',
    `permissions.maintain.filesystem={":minimal"="read",":workspace_roots"="${write ? 'write' : 'read'}"}`,
    'project_doc_max_bytes=0',
    'web_search="disabled"',
    'shell_environment_policy.inherit="core"',
    'shell_environment_policy.set={CI="1"}',
    'shell_environment_policy.exclude=["CODEX_API_KEY","OPENAI_API_KEY"]',
]

const NULL: JsonSchema = { type: 'null' }

// Codex refuses a schema that leaves any property optional.
export const strictSchema = (schema: JsonSchema): JsonSchema => ({
    ...schema,
    ...(schema.properties ?
        {
            additionalProperties: false as const,
            required: Object.keys(schema.properties),
            properties: Object.fromEntries(
                Object.entries(schema.properties).map(([key, child]) => [
                    key,
                    schema.required?.includes(key) ?
                        strictSchema(child)
                    :   { anyOf: [strictSchema(child), NULL] },
                ]),
            ),
        }
    :   {}),
    ...(schema.items ? { items: strictSchema(schema.items) } : {}),
})

// Codex must answer every field, so an optional one it leaves empty comes back null.
export function withoutNulls(schema: JsonSchema, value: unknown): unknown {
    if (Array.isArray(value))
        return value.map((item) => withoutNulls(schema.items ?? {}, item))
    if (!value || typeof value !== 'object') return value
    return Object.fromEntries(
        Object.entries(value).flatMap(([key, child]) =>
            child === null && !schema.required?.includes(key) ?
                []
            :   [[key, withoutNulls(schema.properties?.[key] ?? {}, child)]],
        ),
    )
}

const ownTools = (request: RunRequest, own: CodexOwn): string[] =>
    request.access === 'shell' && request.hands ?
        codexHands(request.hands, own).args
    :   [
            ...(request.access === 'read' ? ['--ephemeral'] : []),
            '--ignore-user-config',
            '--ignore-rules',
            '--skip-git-repo-check',
            ...FEATURES_OFF.flatMap((feature) => ['--disable', feature]),
            ...[
                ...sandbox(request.access === 'edit'),
                ...serversOff(own),
            ].flatMap((entry) => ['-c', entry]),
        ]

export function codexArgs(
    request: RunRequest,
    schemaFile: string,
    own: CodexOwn,
): string[] {
    return [
        'exec',
        '--json',
        '--output-schema',
        schemaFile,
        '--model',
        codexModel(request.model),
        ...ownTools(request, own),
        ...(request.resume ? ['resume', request.resume] : []),
        '--',
        request.prompt,
    ]
}

type Item = {
    type?: string
    text?: string
    command?: string
    exit_code?: number | null
    server?: string
    tool?: string
    arguments?: Record<string, unknown>
    changes?: Array<{ path: string; kind: string }>
    result?: { content?: { text?: string }[] } | null
}

type Line = {
    type?: string
    thread_id?: string
    item?: Item
    message?: string
    error?: { message?: string }
    usage?: {
        input_tokens?: number
        cached_input_tokens?: number
        output_tokens?: number
    }
}

export function unwrapShell(command: string): string {
    const inner =
        /^\S*sh\s+-l?c\s+([\s\S]*)$/.exec(command)?.[1]?.trim() ?? command
    const quote = inner[0]
    if ((quote !== "'" && quote !== '"') || !inner.endsWith(quote)) return inner
    const body = inner.slice(1, -1)
    return quote === "'" ?
            body.replaceAll(`'\\''`, "'")
        :   body.replace(/\\(["\\$`])/g, '$1')
}

const CHANGE: Record<string, string> = { add: 'write', delete: 'delete' }

function itemEvents(line: Line, cwd: string): EngineEvent[] {
    const item = line.item
    if (!item) return []
    const started = line.type === 'item.started'
    const completed = line.type === 'item.completed'
    if (item.type === 'command_execution') {
        const command = unwrapShell(item.command ?? '')
        if (started) return [{ type: 'tool', name: 'run', target: command }]
        return completed ?
                [
                    {
                        type: 'command',
                        command,
                        exitCode: item.exit_code ?? null,
                    },
                ]
            :   []
    }
    if (item.type === 'mcp_tool_call' && started) {
        const target = item.arguments?.command ?? item.arguments?.path
        return [
            {
                type: 'tool',
                name: `mcp__${item.server}__${item.tool}`,
                target: typeof target === 'string' ? target : null,
            },
        ]
    }
    if (!completed) return []
    if (item.type === 'mcp_tool_call' && item.tool === 'run') {
        const command = item.arguments?.command
        return typeof command === 'string' ?
                ranCommand(
                    command,
                    (item.result?.content ?? [])
                        .map((c) => c.text ?? '')
                        .join(''),
                )
            :   []
    }
    if (item.type === 'file_change')
        return (item.changes ?? []).map(({ path, kind }) => ({
            type: 'tool',
            name: CHANGE[kind] ?? 'edit',
            target: path.startsWith('/') ? relative(cwd, path) : path,
        }))
    if (item.type === 'agent_message' && item.text)
        return [{ type: 'say', text: item.text }]
    return []
}

export function parseRetry(text: string, now: Date): string | null {
    const after = /try again in ([^.]+)/i.exec(text)?.[1]
    if (!after) return null
    const unit = { day: 86_400_000, hour: 3_600_000, minute: 60_000 }
    const ms = [...after.matchAll(/(\d+)\s*(day|hour|minute)/gi)].reduce(
        (sum, [, count, name]) =>
            sum + Number(count) * unit[name?.toLowerCase() as 'day'],
        0,
    )
    return ms ? new Date(now.getTime() + ms).toISOString() : null
}

const REFUSED =
    /not logged in|401 unauthorized|invalid_api_key|insufficient_quota|exceeded your current quota|quota exceeded\. check your plan|log out and sign in again|to use codex with your chatgpt plan/i

async function* runCodex(
    ctx: Ctx,
    request: RunRequest,
    env: Record<string, string>,
): AsyncGenerator<EngineEvent> {
    if (request.access === 'shell' && !request.hands) {
        yield { ...DONE, error: 'there is no safe place to run commands' }
        return
    }
    const scratch = mkdtempSync(join(tmpdir(), 'maintain-codex-'))
    try {
        yield* execCodex(ctx, request, env, scratch)
    } finally {
        rmSync(scratch, { recursive: true, force: true })
    }
}

async function* execCodex(
    ctx: Ctx,
    request: RunRequest,
    env: Record<string, string>,
    scratch: string,
): AsyncGenerator<EngineEvent> {
    const bin = request.bin ?? 'codex'
    const schemaFile = join(scratch, 'schema.json')
    writeFileSync(schemaFile, JSON.stringify(strictSchema(request.schema)))
    const own = await codexOwn(ctx, {
        bin,
        env,
        cwd: request.cwd,
        catalog: join(scratch, 'models.json'),
    }).catch(() => null)
    if (!own) {
        yield { ...DONE, error: 'Codex could not be kept to its own tools' }
        return
    }
    const stream = execLines(ctx, bin, codexArgs(request, schemaFile, own), {
        cwd: request.cwd,
        env: {
            ...env,
            ...(request.hands ? codexHands(request.hands, own).env : {}),
        },
        cleanEnv: true,
        group: true,
        timeoutMs: request.timeoutMs,
        graceMs: request.graceMs ?? 10_000,
        ...(request.signal ? { signal: request.signal } : {}),
    })
    let sessionId: string | null = null
    let tokens: Tokens | null = null
    let answer: string | null = null
    let raw = ''
    let said = ''
    let failed = false
    let next = await stream.next()
    for (; !next.done; next = await stream.next()) {
        request.onRaw?.(next.value)
        const line = parseLine<Line>(next.value)
        if (!line) continue
        if (line.type === 'thread.started') {
            sessionId = line.thread_id ?? null
            yield { type: 'started', sessionId }
        }
        if (line.type === 'error') said = line.message ?? said
        if (line.type === 'turn.failed') {
            failed = true
            said = line.error?.message ?? said
        }
        if (line.type === 'turn.completed' && line.usage) {
            const cached = line.usage.cached_input_tokens ?? 0
            tokens = {
                input: (line.usage.input_tokens ?? 0) - cached,
                output: line.usage.output_tokens ?? 0,
                cached,
            }
        }
        if (
            line.type === 'item.completed'
            && line.item?.type === 'agent_message'
        ) {
            answer = line.item.text ?? answer
            raw = next.value
        }
        yield* itemEvents(line, request.cwd)
    }
    const result = next.value
    const done: DoneEvent = {
        ...DONE,
        raw: raw || result.stdout,
        sessionId,
        tokens,
        costUsd: tokens ? costOf(codexModel(request.model), tokens) : null,
    }
    const why = stopped(request, result)
    if (why) {
        yield { ...done, error: why }
        return
    }
    const text = `${said}\n${result.stderr}`
    if (result.code !== 0 || failed) {
        if (/no rollout found for thread/i.test(text)) {
            yield {
                ...done,
                sessionId: null,
                failure: 'no-session',
                error: 'the earlier session is gone',
            }
            return
        }
        // What it logs holds every refusal it got over: only its last word counts.
        if (REFUSED.test(said || result.stderr)) {
            yield {
                ...done,
                failure: 'signed-out',
                error: 'Codex refused the sign-in',
            }
            return
        }
        if (LIMIT.test(text)) {
            yield {
                type: 'limit',
                reached: true,
                window: null,
                usedPercent: null,
                resetsAt: parseRetry(text, ctx.now()),
            }
            yield {
                ...done,
                error: 'the Codex usage or rate limit was reached',
            }
            return
        }
        yield {
            ...done,
            error: `the agent failed (exit ${result.code}): ${text.trim().slice(0, 300)}`,
        }
        return
    }
    let parsed: unknown
    try {
        parsed = withoutNulls(request.schema, JSON.parse(answer ?? ''))
    } catch {
        yield { ...done, error: 'the run ended without structured output' }
        return
    }
    const problem = validate(request.schema, parsed)
    yield problem ?
        { ...done, error: `invalid agent answer: ${problem}` }
    :   { ...done, ok: true, answer: parsed }
}

async function appServer(
    ctx: Ctx,
    bin: string,
    env: Record<string, string>,
    methods: Array<[string, object?]>,
): Promise<unknown[]> {
    const pending = new Set(methods.map((_, i) => i + 1))
    const answers: unknown[] = []
    const input = [
        {
            id: 0,
            method: 'initialize',
            params: { clientInfo: { name: 'maintain', version: '0' } },
        },
        { method: 'initialized' },
        ...methods.map(([method, params], i) => ({
            id: i + 1,
            method,
            ...(params ? { params } : {}),
        })),
    ]
    await ctx.exec(bin, ['app-server'], {
        env,
        cleanEnv: true,
        timeoutMs: 20_000,
        input: input.map((message) => `${JSON.stringify(message)}\n`).join(''),
        onLine: (text) => {
            const line = parseLine<{ id?: number; result?: unknown }>(text)
            if (line?.id !== undefined && pending.delete(line.id))
                answers[line.id - 1] = line.result
        },
        closeInputOn: () => pending.size === 0,
    })
    return answers
}

type RateWindow = {
    usedPercent?: number
    windowDurationMins?: number
    resetsAt?: number
} | null

type Limits = {
    rateLimits?: { primary?: RateWindow; secondary?: RateWindow }
}

export function parseLimits(limits: Limits | undefined): WindowReading[] {
    const { primary, secondary } = limits?.rateLimits ?? {}
    return [primary, secondary].flatMap((w): WindowReading[] => {
        const window =
            w?.windowDurationMins === 300 ? 'short'
            : w?.windowDurationMins === 10_080 ? 'week'
            : null
        if (!w || !window || w.usedPercent === undefined) return []
        return [
            {
                window,
                usedPercent: w.usedPercent,
                resetsAt:
                    w.resetsAt ?
                        new Date(w.resetsAt * 1000).toISOString()
                    :   null,
            },
        ]
    })
}

type Account = {
    account?: { type?: string; email?: string; planType?: string } | null
}
type Models = { data?: Array<{ id: string; hidden?: boolean }> }

const LOGIN = 'codex login'

async function statusOfCodex(
    ctx: Ctx,
    bin: string,
    env: Record<string, string>,
): Promise<EngineStatus> {
    const status: EngineStatus = {
        engine: 'codex',
        installed: false,
        version: null,
        signedIn: false,
        account: null,
        plan: null,
        billing: null,
        models: [],
        expiresAt: null,
        problem: null,
    }
    const version = await ctx
        .exec(bin, ['--version'], { env, cleanEnv: true, timeoutMs: 15_000 })
        .catch(() => null)
    if (!version || version.missing || version.code !== 0)
        return {
            ...status,
            problem: {
                sentence:
                    'Codex, the program of ChatGPT, is not installed on this computer.',
                command: 'curl -fsSL https://chatgpt.com/codex/install.sh | sh',
            },
        }
    status.installed = true
    status.version = /\d+\.\d+\.\d+/.exec(version.stdout)?.[0] ?? null
    const [said, models] = (await appServer(ctx, bin, env, [
        ['account/read', {}],
        ['model/list', {}],
    ]).catch(() => [])) as [Account?, Models?]
    status.models = (models?.data ?? [])
        .filter((model) => !model.hidden)
        .map((model) => model.id)
    const account = said?.account ?? null
    // codex exec takes the key in the environment over its stored sign-in.
    const key = env.CODEX_API_KEY !== undefined || account?.type === 'apiKey'
    if (!key && !account)
        return {
            ...status,
            problem: {
                sentence: 'ChatGPT is installed but not signed in.',
                command: LOGIN,
            },
        }
    return {
        ...status,
        signedIn: true,
        billing: key ? 'key' : 'plan',
        account: key ? null : (account?.email ?? null),
        plan: key ? null : (account?.planType ?? null),
        ...(key && account?.type === 'chatgpt' ?
            { note: 'Your API key pays for this, not your plan.' }
        :   {}),
    }
}

export function codexEngine(
    ctx: Ctx,
    options: {
        bin?: string
        sourceEnv?: SourceEnv
        secrets?: CodexSecrets
    } = {},
): Engine {
    const safe = scrubbing(ctx)
    rememberSecret(options.secrets?.apiKey)

    const env = () =>
        codexEnv(options.sourceEnv ?? process.env, options.secrets)
    const bin = options.bin ?? 'codex'
    return {
        id: 'codex',
        model: codexModel,
        run: (request) => {
            rememberSecret(request.hands?.key)
            return runCodex(safe, { bin: options.bin, ...request }, env())
        },
        status: () => statusOfCodex(safe, bin, env()),
        async allowance() {
            if (env().CODEX_API_KEY) return []
            const [limits] = await appServer(safe, bin, env(), [
                ['account/rateLimits/read'],
            ])
            return parseLimits(limits as Limits | undefined)
        },
    }
}
