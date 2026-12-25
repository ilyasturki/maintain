import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { join } from 'node:path'
import { mkdirSync } from '../core/disk.ts'
import type { Hands } from '../agent/engine.ts'
import { isPlain } from '../api/sentences.ts'
import { scrub } from '../core/scrub.ts'
import type { Ctx } from '../core/ctx.ts'
import type { FixEnv } from './env.ts'
import { CI_ENV } from './env.ts'
import { cloneCtx } from './sandbox.ts'

const OUTPUT_LIMIT = 30_000
const FILE_LIMIT = 400_000
const RUN_SECONDS = 120
const PING_MS = 10_000

type Input = Record<string, unknown>
type Said = { text: string; failed?: boolean }
type Tool = {
    description: string
    properties: Record<string, { type: string; description: string }>
    required: string[]
    call(input: Input, signal: AbortSignal): Promise<Said>
}

export type HandCall = { tool: string; target: string; failed: boolean }

export type OpenHands = {
    hands: Hands
    calls: HandCall[]
    stop(): Promise<void>
}

const text = (input: Input, key: string): string => {
    const value = input[key]
    if (typeof value !== 'string') throw new Error(`${key} must be a text`)
    return value
}

const whole = (input: Input, key: string, fallback: number): number => {
    const value = Number(input[key] ?? fallback)
    if (!Number.isFinite(value) || value < 1)
        throw new Error(`${key} must be a number above 0`)
    return Math.floor(value)
}

function middleCut(output: string): string {
    if (output.length <= OUTPUT_LIMIT) return output
    const half = OUTPUT_LIMIT / 2
    return `${output.slice(0, half)}\n[… ${output.length - OUTPUT_LIMIT} characters left out …]\n${output.slice(-half)}`
}

function toolsFor(
    ctx: Ctx,
    dir: string,
    deadline: number,
    onPlan?: (sentence: string) => void,
    onWrite?: (path: string) => void,
) {
    const left = (): number => Math.max(1000, deadline - ctx.now().getTime())
    const inside = (
        script: string,
        path: string,
        signal: AbortSignal,
        input?: string,
    ) =>
        ctx.exec('sh', ['-c', script, 'sh', path], {
            cwd: dir,
            signal,
            timeoutMs: Math.min(60_000, left()),
            ...(input === undefined ? {} : { input }),
        })
    const load = async (path: string, signal: AbortSignal): Promise<string> => {
        const { code, stdout, stderr } = await inside(
            `[ -d "$1" ] && { echo "$1 is a folder" >&2; exit 1; }; [ -f "$1" ] || { echo "there is no file $1" >&2; exit 1; }; [ "$(wc -c < "$1")" -le ${FILE_LIMIT} ] || { echo "$1 is too large: look at a part of it with run" >&2; exit 1; }; cat -- "$1"`,
            path,
            signal,
        )
        if (code !== 0) throw new Error(stderr.trim() || `cannot read ${path}`)
        return stdout
    }
    const save = async (
        path: string,
        content: string,
        signal: AbortSignal,
    ): Promise<void> => {
        const { code, stderr } = await inside(
            'mkdir -p -- "$(dirname -- "$1")" && cat > "$1"',
            path,
            signal,
            content,
        )
        if (code !== 0) throw new Error(stderr.trim() || `cannot write ${path}`)
        onWrite?.(path)
    }
    const file = { type: 'string', description: 'path, from the root' }
    const tools: Record<string, Tool> = {
        run: {
            description: `Run a shell command at the root of the repository and get its output. Everything it started stops when it returns, so start a server and use it in one command. The network reaches the public internet over http and https only.`,
            properties: {
                command: { type: 'string', description: 'the command, for sh' },
                seconds: {
                    type: 'number',
                    description: `when to stop it, ${RUN_SECONDS} by default; ask for more for an install or a build`,
                },
            },
            required: ['command'],
            async call(input, signal) {
                const seconds = whole(input, 'seconds', RUN_SECONDS)
                const result = await ctx.exec(
                    'sh',
                    ['-c', `exec 2>&1\n${text(input, 'command')}`],
                    {
                        cwd: dir,
                        env: CI_ENV,
                        group: true,
                        signal,
                        timeoutMs: Math.min(seconds * 1000, left()),
                    },
                )
                const end =
                    result.timedOut ?
                        'stopped: it took too long'
                    :   `exit code ${result.code}`
                return {
                    text: `${middleCut(`${result.stdout}${result.stderr}`)}\n[${end}]`,
                    failed: result.code !== 0,
                }
            },
        },
        read: {
            description: 'Read a text file of the repository.',
            properties: {
                path: file,
                from: { type: 'number', description: 'first line, 1 first' },
                lines: { type: 'number', description: 'how many lines' },
            },
            required: ['path'],
            async call(input, signal) {
                const all = (await load(text(input, 'path'), signal)).split(
                    '\n',
                )
                const from = whole(input, 'from', 1)
                const lines = whole(input, 'lines', 2000)
                const part = all.slice(from - 1, from - 1 + lines)
                const rest = all.length - (from - 1 + part.length)
                return {
                    text:
                        part.join('\n')
                        + (rest > 0 ? `\n[${rest} more lines]` : ''),
                }
            },
        },
        write: {
            description:
                'Create a file of the repository, or replace all it holds.',
            properties: {
                path: file,
                content: { type: 'string', description: 'the whole file' },
            },
            required: ['path', 'content'],
            async call(input, signal) {
                await save(text(input, 'path'), text(input, 'content'), signal)
                return { text: 'written' }
            },
        },
        edit: {
            description:
                'Replace one exact piece of text in a file. It must appear once, unless all is true.',
            properties: {
                path: file,
                old: { type: 'string', description: 'the exact text there' },
                new: { type: 'string', description: 'what replaces it' },
                all: { type: 'boolean', description: 'replace every one' },
            },
            required: ['path', 'old', 'new'],
            async call(input, signal) {
                const path = text(input, 'path')
                const old = text(input, 'old')
                if (!old) throw new Error('old is empty: use write')
                const parts = (await load(path, signal)).split(old)
                const found = parts.length - 1
                if (found === 0) throw new Error(`old is not in ${path}`)
                if (found > 1 && input.all !== true)
                    throw new Error(`old is ${found} times in ${path}`)
                await save(path, parts.join(text(input, 'new')), signal)
                return { text: found === 1 ? 'edited' : `edited ${found}` }
            },
        },
    }
    if (onPlan)
        tools.plan = {
            description:
                'Tell the owner what you are going to do, before you change anything.',
            properties: {
                sentence: {
                    type: 'string',
                    description:
                        'one plain sentence, at most 20 words, no file name and no technical word',
                },
            },
            required: ['sentence'],
            async call(input) {
                const plan = planOf(text(input, 'sentence'))
                if (!plan)
                    throw new Error(
                        'the owner is not technical: say what changes for the people who use the app, in one short sentence without technical words',
                    )
                onPlan(plan)
                return { text: 'the owner sees it' }
            },
        }
    return tools
}

export function planOf(said: string | undefined): string | null {
    const plan = scrub(said ?? '')
        .trim()
        .replace(/\s+/g, ' ')
        .replace(/\.$/, '')
    return plan && plan.length <= 160 && isPlain(plan) ? plan : null
}

type Rpc = { id?: number | string; method?: string; params?: Input }

const reply = (id: Rpc['id'], result: unknown): string =>
    JSON.stringify({ jsonrpc: '2.0', id, result })

function streamed(answer: Promise<string>): Response {
    const encoder = new TextEncoder()
    let ping: Timer
    return new Response(
        new ReadableStream({
            async start(stream) {
                ping = setInterval(
                    () => stream.enqueue(encoder.encode(': still on it\n\n')),
                    PING_MS,
                )
                const body = await answer
                clearInterval(ping)
                try {
                    stream.enqueue(
                        encoder.encode(`event: message\ndata: ${body}\n\n`),
                    )
                    stream.close()
                } catch {}
            },
            cancel: () => clearInterval(ping),
        }),
        { headers: { 'content-type': 'text/event-stream' } },
    )
}

const json = (body: string): Response =>
    new Response(body, { headers: { 'content-type': 'application/json' } })

const digest = (value: string): Buffer =>
    createHash('sha256').update(value).digest()

export function openHands(
    env: FixEnv,
    options: {
        dir: string
        scratch?: string
        timeoutMs: number
        onPlan?: (sentence: string) => void
        onWrite?: (path: string) => void
    },
): OpenHands {
    const ctx = cloneCtx(env, {
        network: true,
        sandbox: true,
        ...(options.scratch ? { scratch: options.scratch } : {}),
    })
    const tools = toolsFor(
        ctx,
        options.dir,
        env.ctx.now().getTime() + options.timeoutMs,
        options.onPlan,
        options.onWrite,
    )
    const key = randomBytes(32).toString('hex')
    const expected = digest(`Bearer ${key}`)
    const calls: HandCall[] = []
    const over = new AbortController()
    env.signal?.addEventListener('abort', () => over.abort(), {
        once: true,
        signal: over.signal,
    })

    async function call(id: Rpc['id'], params: Input): Promise<string> {
        const name = String(params.name)
        const input = (params.arguments ?? {}) as Input
        const tool = Object.hasOwn(tools, name) ? tools[name] : undefined
        let said: Said
        try {
            if (!tool) throw new Error(`there is no tool ${name}`)
            said = await tool.call(input, over.signal)
        } catch (error) {
            said = { text: (error as Error).message, failed: true }
        }
        calls.push({
            tool: name,
            target: String(input.command ?? input.path ?? '').slice(0, 500),
            failed: said.failed === true,
        })
        return reply(id, {
            content: [{ type: 'text', text: said.text || '(no output)' }],
            isError: said.failed === true,
        })
    }

    const server = Bun.serve({
        hostname: '127.0.0.1',
        port: 0,
        idleTimeout: 0,
        async fetch(request) {
            const given = digest(request.headers.get('authorization') ?? '')
            if (!timingSafeEqual(given, expected))
                return new Response(null, { status: 401 })
            if (request.method !== 'POST')
                return new Response(null, { status: 405 })
            let rpc: Rpc
            try {
                rpc = (await request.json()) as Rpc
            } catch {
                return new Response(null, { status: 400 })
            }
            if (rpc.id === undefined) return new Response(null, { status: 202 })
            switch (rpc.method) {
                case 'initialize':
                    return json(
                        reply(rpc.id, {
                            protocolVersion:
                                rpc.params?.protocolVersion ?? '2025-06-18',
                            capabilities: { tools: {} },
                            serverInfo: { name: 'hands', version: '1' },
                        }),
                    )
                case 'ping':
                    return json(reply(rpc.id, {}))
                case 'tools/list':
                    return json(
                        reply(rpc.id, {
                            tools: Object.entries(tools).map(
                                ([name, tool]) => ({
                                    name,
                                    description: tool.description,
                                    inputSchema: {
                                        type: 'object',
                                        properties: tool.properties,
                                        required: tool.required,
                                    },
                                }),
                            ),
                        }),
                    )
                case 'tools/call':
                    return streamed(call(rpc.id, rpc.params ?? {}))
                default:
                    return json(
                        JSON.stringify({
                            jsonrpc: '2.0',
                            id: rpc.id,
                            error: { code: -32601, message: 'not known here' },
                        }),
                    )
            }
        },
    })
    return {
        hands: {
            url: `http://127.0.0.1:${server.port}/mcp`,
            keyEnv: 'HANDS_KEY',
            key,
            tools: Object.keys(tools),
        },
        calls,
        async stop() {
            over.abort()
            await server.stop(true)
        },
    }
}

export function deskOf(home: string, changeId: string): string {
    const name = createHash('sha256').update(changeId).digest('hex')
    const dir = join(home, 'desks', name.slice(0, 20))
    mkdirSync(dir, { recursive: true })
    return dir
}
