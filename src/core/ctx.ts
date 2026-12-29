import { closeSync } from 'node:fs'
import { readFile, stat } from 'node:fs/promises'
import { lookup } from 'node:dns/promises'
import { type Socket, connect as connectPlain, isIP } from 'node:net'
import { connect, checkServerIdentity } from 'node:tls'
import { availableParallelism, loadavg } from 'node:os'
import { join } from 'node:path'
import { openSync, mkdir, writeFile } from './disk.ts'

export type ExecOptions = {
    cwd?: string
    env?: Record<string, string | undefined>
    input?: string | Uint8Array
    timeoutMs?: number
    cleanEnv?: boolean
    group?: boolean
    graceMs?: number
    signal?: AbortSignal
    onLine?: (line: string) => void
    // stdin stays open after `input` until a stdout line satisfies this.
    closeInputOn?: (line: string) => boolean
    // stdin stays open, for what is only known later.
    onInput?: (write: (text: string) => void) => void
    // A file the program finds open for reading as descriptor 3.
    fd3?: string
    // The program is not ours: past this many bytes it is stopped, and the system keeps no image of it when it crashes.
    untrustedOutput?: number
}

export type ExecResult = {
    code: number | null
    stdout: string
    stderr: string
    timedOut: boolean
    missing?: string
}

export type LogLevel = 'debug' | 'info' | 'warn' | 'error'

export type CacheEntry = { text: string; at: Date }

export type TlsPeer = {
    validTo: string
    hostnameOk: boolean
    authorized: boolean
    authError: string | null
}

export type SignIn = {
    by: 'token' | 'app' | 'computer'
    // What GitHub signs the App's own pull requests with.
    login: string | null
}

export type Ctx = {
    configDir?: string
    signIn?(): Promise<SignIn>
    scheduled?: boolean
    // Nothing outside may change, and nothing is asked of anyone: see `dryCtx`.
    dry?: boolean
    tls: { peer(host: string, port: number): Promise<TlsPeer> }
    cache: {
        read(key: string): Promise<CacheEntry | null>
        write(key: string, text: string): Promise<void>
    }
    exec(
        cmd: string,
        args: readonly string[],
        opts?: ExecOptions,
    ): Promise<ExecResult>
    fetch(input: string | URL, init?: BunFetchRequestInit): Promise<Response>
    resolve?(host: string): Promise<string[]>
    // A connection to a mail server; `secure` upgrades one, the certificate checked in both.
    dial?(to: {
        host: string
        port: number
        tls: boolean
        timeoutMs: number
    }): Promise<Socket>
    secure?(socket: Socket, host: string): Promise<Socket>
    now(): Date
    load(): { load1: number; cpus: number }
    readFile(path: string): Promise<string | null>
    glob(pattern: string, cwd: string): Promise<string[]>
    log(level: LogLevel, message: string): void
}

const DEFAULT_TIMEOUT_MS = 60_000

async function readLines(
    stream: ReadableStream<Uint8Array>,
    onLine: (line: string) => void,
): Promise<string> {
    const decoder = new TextDecoder()
    let all = ''
    let rest = ''
    for await (const chunk of stream) {
        const text = decoder.decode(chunk, { stream: true })
        all += text
        const lines = (rest + text).split('\n')
        rest = lines.pop() ?? ''
        for (const line of lines) onLine(line)
    }
    if (rest) onLine(rest)
    return all
}

async function collect(
    stream: ReadableStream<Uint8Array>,
    limit: number,
    over: () => void,
): Promise<string> {
    const chunks: Uint8Array[] = []
    let size = 0
    for await (const chunk of stream) {
        if (size > limit) continue
        size += chunk.length
        if (size > limit) over()
        else chunks.push(chunk)
    }
    return new TextDecoder().decode(Buffer.concat(chunks))
}

// eslint-disable-next-line no-control-regex
const CONTROL = /\x1b(?!\[[0-9;]*m)|[\0-\x08\x0b-\x1a\x1c-\x1f\x7f-\x9f]/g

// What an app prints must not drive the terminal it is shown in.
export const forTerminal = (text: string): string => text.replace(CONTROL, '')

export function realCtx(
    options: {
        quiet?: boolean
        cacheDir?: string
        configDir?: string
        load?: () => { load1: number; cpus: number }
    } = {},
): Ctx {
    const cacheFile = (key: string): string =>
        join(options.cacheDir ?? '', key.replace(/[^\w.-]/g, '_'))
    return {
        configDir: options.configDir,
        tls: {
            peer: (host, port) =>
                new Promise<TlsPeer>((resolve, reject) => {
                    const socket = connect({
                        host,
                        port,
                        servername: host,
                        rejectUnauthorized: false,
                        timeout: 10_000,
                    })
                    socket.once('timeout', () => {
                        socket.destroy()
                        reject(new Error('timed out'))
                    })
                    socket.once('error', reject)
                    socket.once('secureConnect', () => {
                        const cert = socket.getPeerCertificate()
                        const validTo = new Date(cert.valid_to)
                        if (Number.isNaN(validTo.getTime())) {
                            socket.destroy()
                            reject(new Error('no certificate dates'))
                            return
                        }
                        const result: TlsPeer = {
                            validTo: validTo.toISOString(),
                            hostnameOk:
                                checkServerIdentity(host, cert) === undefined,
                            authorized: socket.authorized,
                            authError:
                                socket.authorizationError ?
                                    String(socket.authorizationError)
                                :   null,
                        }
                        socket.end()
                        resolve(result)
                    })
                }),
        },
        dial: ({ host, port, tls, timeoutMs }) =>
            new Promise<Socket>((resolve, reject) => {
                const socket: Socket =
                    tls ?
                        connect({
                            host,
                            port,
                            servername: isIP(host) ? undefined : host,
                        })
                    :   connectPlain({ host, port })
                const late = setTimeout(() => {
                    socket.destroy()
                    reject(new DOMException('timed out', 'TimeoutError'))
                }, timeoutMs)
                socket.once('error', (error) => {
                    clearTimeout(late)
                    reject(error)
                })
                socket.once(tls ? 'secureConnect' : 'connect', () => {
                    clearTimeout(late)
                    resolve(socket)
                })
            }),
        secure: (plain, host) =>
            new Promise<Socket>((resolve, reject) => {
                const socket = connect({
                    socket: plain,
                    host,
                    servername: isIP(host) ? undefined : host,
                })
                socket.setTimeout(15_000, () => {
                    socket.destroy()
                    reject(new Error('timed out'))
                })
                socket.once('error', reject)
                socket.once('secureConnect', () => {
                    socket.setTimeout(0)
                    resolve(socket)
                })
            }),
        async resolve(host) {
            const found = await lookup(host, { all: true })
            return found.map((entry) => entry.address)
        },
        cache: {
            async read(key) {
                if (!options.cacheDir) return null
                try {
                    const file = cacheFile(key)
                    return {
                        text: await readFile(file, 'utf8'),
                        at: (await stat(file)).mtime,
                    }
                } catch {
                    return null
                }
            },
            async write(key, text) {
                if (!options.cacheDir) return
                await mkdir(options.cacheDir, { recursive: true })
                await writeFile(cacheFile(key), text)
            },
        },
        async exec(cmd, args, opts = {}) {
            const env =
                opts.cleanEnv ? (opts.env as Record<string, string>)
                : opts.env ? { ...process.env, ...opts.env }
                : process.env
            // Util-linux: the kernel kills the child if this process dies, even by kill -9.
            const setpriv = opts.group ? Bun.which('setpriv') : null
            const tied =
                setpriv
                && Bun.which(cmd, {
                    PATH: env.PATH ?? '',
                    cwd: opts.cwd ?? process.cwd(),
                })
            const prlimit =
                opts.untrustedOutput === undefined ? null : Bun.which('prlimit')
            const argv = [
                ...(tied ? [setpriv, '--pdeathsig', 'KILL', '--'] : []),
                // 1 and not 0: a limit of 0 still hands the crash to the system's own collector.
                ...(prlimit ? [prlimit, '--core=1:1', '--'] : []),
                cmd,
                ...args,
            ]
            const fd3 = opts.fd3 ? openSync(opts.fd3, 'r') : null
            const spawn = () =>
                Bun.spawn(argv, {
                    cwd: opts.cwd,
                    env,
                    stdio: [
                        opts.onInput ? 'pipe'
                        : opts.input === undefined ? 'ignore'
                        : opts.closeInputOn ? 'pipe'
                        : new Blob([opts.input as BlobPart]),
                        'pipe',
                        'pipe',
                        ...(fd3 === null ? [] : [fd3]),
                    ],
                    detached: opts.group === true,
                })
            let proc: ReturnType<typeof spawn>
            try {
                proc = spawn()
            } catch (error) {
                if (/Executable not found/.test((error as Error).message))
                    return {
                        code: 127,
                        stdout: '',
                        stderr: `Executable not found in $PATH: "${cmd}"`,
                        timedOut: false,
                        missing: cmd,
                    }
                throw error
            } finally {
                if (fd3 !== null) closeSync(fd3)
            }
            const signal = (name: NodeJS.Signals): void => {
                try {
                    if (opts.group) process.kill(-proc.pid, name)
                    else proc.kill(name)
                } catch {}
            }
            let timedOut = false
            let hardKill: Timer | undefined
            const stop = (): void => {
                if (opts.group) {
                    signal('SIGINT')
                    hardKill = setTimeout(
                        () => signal('SIGKILL'),
                        opts.graceMs ?? 5_000,
                    )
                } else signal('SIGKILL')
            }
            const sink =
                opts.closeInputOn && opts.input !== undefined ?
                    (proc.stdin as import('bun').FileSink)
                :   null
            sink?.write(opts.input as string | Uint8Array)
            void sink?.flush()
            opts.onInput?.((text) => {
                const later = proc.stdin as import('bun').FileSink
                later.write(text)
                void later.flush()
            })
            const onLine =
                sink ?
                    (line: string): void => {
                        opts.onLine?.(line)
                        if (opts.closeInputOn?.(line)) void sink.end()
                    }
                :   opts.onLine
            const timer = setTimeout(() => {
                timedOut = true
                stop()
            }, opts.timeoutMs ?? DEFAULT_TIMEOUT_MS)
            if (opts.signal?.aborted) stop()
            else opts.signal?.addEventListener('abort', stop, { once: true })
            const limit = opts.untrustedOutput ?? Infinity
            const flooded = (): void => signal('SIGKILL')
            try {
                const [stdout, stderr, code] = await Promise.all([
                    onLine ?
                        readLines(proc.stdout, onLine)
                    :   collect(proc.stdout, limit, flooded),
                    collect(proc.stderr, limit, flooded),
                    proc.exited,
                ])
                if (opts.group) signal('SIGKILL')
                return {
                    code: timedOut ? null : code,
                    stdout,
                    stderr,
                    timedOut,
                }
            } finally {
                clearTimeout(timer)
                clearTimeout(hardKill)
                opts.signal?.removeEventListener('abort', stop)
            }
        },
        fetch: (input, init) => fetch(input, init),
        now: () => new Date(),
        load:
            options.load
            ?? (() => ({
                load1: loadavg()[0] ?? 0,
                cpus: availableParallelism(),
            })),
        async readFile(path) {
            try {
                return await readFile(path, 'utf8')
            } catch (error) {
                if ((error as NodeJS.ErrnoException).code === 'ENOENT')
                    return null
                throw error
            }
        },
        async glob(pattern, cwd) {
            const found = await Array.fromAsync(
                new Bun.Glob(pattern).scan({ cwd, dot: true }),
            )
            return found.toSorted()
        },
        log(level, message) {
            if (options.quiet && level !== 'error') return
            process.stderr.write(forTerminal(`${level}: ${message}\n`))
        },
    }
}

export type FakeCall =
    | { kind: 'exec'; cmd: string; args: readonly string[]; opts?: ExecOptions }
    | { kind: 'fetch'; url: string; init?: RequestInit }
    | { kind: 'tls'; host: string; port: number }
    | { kind: 'readFile'; path: string }
    | { kind: 'glob'; pattern: string; cwd: string }
    | { kind: 'log'; level: LogLevel; message: string }

export type FakeExecHandler =
    | Partial<ExecResult>
    | ((
          args: readonly string[],
          opts: ExecOptions | undefined,
      ) => Partial<ExecResult>)

export type FakeFetchFixture = {
    status?: number
    body?: string | Uint8Array
    json?: unknown
    headers?: Record<string, string>
}

export type FakeCtxOptions = {
    now?: Date | string
    files?: Record<string, string>
    exec?: Record<string, FakeExecHandler>
    fetch?: Record<string, FakeFetchFixture>
    configDir?: string
    tls?: Record<string, TlsPeer | Error>
    load?: { load1: number; cpus: number }
}

export type FakeCtx = Ctx & {
    calls: FakeCall[]
    files: Record<string, string>
    setNow(now: Date | string): void
    advance(ms: number): void
}

export function execKey(cmd: string, args: readonly string[]): string {
    return [cmd, ...args].join(' ')
}

export function fakeCtx(options: FakeCtxOptions = {}): FakeCtx {
    let current = new Date(options.now ?? '2026-01-01T00:00:00.000Z')
    const files = { ...options.files }
    const calls: FakeCall[] = []
    const cached = new Map<string, CacheEntry>()
    return {
        configDir: options.configDir,
        tls: {
            async peer(host, port) {
                calls.push({ kind: 'tls', host, port })
                const fixture = options.tls?.[host]
                if (!fixture)
                    throw new Error(`fake ctx: no tls fixture for ${host}`)
                if (fixture instanceof Error) throw fixture
                return fixture
            },
        },
        cache: {
            async read(key) {
                return cached.get(key) ?? null
            },
            async write(key, text) {
                cached.set(key, { text, at: new Date(current) })
            },
        },
        calls,
        files,
        setNow(now) {
            current = new Date(now)
        },
        advance(ms) {
            current = new Date(current.getTime() + ms)
        },
        async exec(cmd, args, opts) {
            calls.push({ kind: 'exec', cmd, args, opts })
            const handler = options.exec?.[execKey(cmd, args)]
            if (!handler)
                throw new Error(
                    `fake ctx: no exec fixture for \`${execKey(cmd, args)}\``,
                )
            const result =
                typeof handler === 'function' ? handler(args, opts) : handler
            if (opts?.onLine && result.stdout)
                for (const line of result.stdout.split('\n'))
                    if (line) opts.onLine(line)
            return {
                code: 0,
                stdout: '',
                stderr: '',
                timedOut: false,
                ...result,
            }
        },
        async fetch(input, init) {
            const url = String(input)
            calls.push({ kind: 'fetch', url, init })
            const fixture = options.fetch?.[url]
            if (!fixture)
                throw new Error(`fake ctx: no fetch fixture for ${url}`)
            return new Response(
                fixture.json === undefined ?
                    ((fixture.body ?? '') as BodyInit)
                :   JSON.stringify(fixture.json),
                { status: fixture.status ?? 200, headers: fixture.headers },
            )
        },
        now: () => new Date(current),
        load: () => options.load ?? { load1: 0, cpus: 4 },
        async readFile(path) {
            calls.push({ kind: 'readFile', path })
            return files[path] ?? null
        },
        async glob(pattern, cwd) {
            calls.push({ kind: 'glob', pattern, cwd })
            const prefix = cwd.endsWith('/') ? cwd : `${cwd}/`
            const glob = new Bun.Glob(pattern)
            return Object.keys(files)
                .filter((path) => path.startsWith(prefix))
                .map((path) => path.slice(prefix.length))
                .filter((path) => glob.match(path))
                .toSorted()
        },
        log(level, message) {
            calls.push({ kind: 'log', level, message })
        },
    }
}
