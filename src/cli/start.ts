import { mkdirSync } from 'node:fs'
import { readdir } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, resolve as absolute } from 'node:path'
import type { QueryEnv } from '../api/queries.ts'
import {
    type ServerOptions,
    embeddedUiDir,
    startServer,
} from '../api/server.ts'
import { loadToken } from '../api/token.ts'
import { BRAND } from '../core/brand.ts'
import { discard } from '../core/discard.ts'
import { UserError } from '../core/errors.ts'
import {
    type LockInfo,
    acquireLock,
    daemonLockPath,
    readLock,
} from '../daemon/lock.ts'
import { lowerPriority } from '../daemon/priority.ts'
import { type Level, type Runner, startRunner } from '../daemon/runner.ts'
import { DETECTORS } from '../detectors/index.ts'
import type { CliIo } from './run.ts'
import { startCommand } from './unit.ts'

export type StartOptions = {
    port: number
    host: string
    intervalMs: number
    open: boolean
    pageOnly: boolean
}

const ANY_HOST = new Set(['0.0.0.0', '::', '[::]'])

export function addressOf(host: string, port: number): string {
    const reachable =
        ANY_HOST.has(host) ? '127.0.0.1'
        : host.includes(':') && !host.startsWith('[') ? `[${host}]`
        : host
    return `http://${reachable}:${port}`
}

function hasBrowser(io: CliIo): boolean {
    if (!process.stdout.isTTY || io.env.JOURNAL_STREAM || io.env.SSH_CONNECTION)
        return false
    return (
        process.platform === 'darwin'
        || Boolean(io.env.DISPLAY || io.env.WAYLAND_DISPLAY)
    )
}

function openBrowser(io: CliIo, address: string): void {
    const command = process.platform === 'darwin' ? 'open' : 'xdg-open'
    void io.ctx.exec(command, [address], { timeoutMs: 10_000 }).catch(() => {})
}

function announce(io: CliIo, options: StartOptions, address: string): void {
    io.out(`${BRAND} is running. Open ${address}\n`)
    if (options.open && hasBrowser(io)) openBrowser(io, address)
}

// The first one may still be opening its port when a second one starts.
async function holder(home: string): Promise<LockInfo | null> {
    for (let left = 10; ; left--) {
        const lock = readLock(daemonLockPath(home))
        if (lock.state !== 'held') return null
        if (lock.info.url || left === 0) return lock.info
        await Bun.sleep(100)
    }
}

async function freshLink(
    io: CliIo,
    url: string,
    token: string,
): Promise<string> {
    try {
        const response = await io.ctx.fetch(`${url}/login/link`, {
            method: 'POST',
            headers: { authorization: `Bearer ${token}` },
        })
        const { path } = (await response.json()) as { path?: unknown }
        if (response.ok && typeof path === 'string') return `${url}${path}`
    } catch {}
    return url
}

function listen(options: ServerOptions): Bun.Server<undefined> {
    try {
        return startServer(options)
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EADDRINUSE') throw error
        throw new UserError(
            `another program already uses port ${options.port}: choose one with --port, for example --port ${options.port + 1}`,
        )
    }
}

// With MAINTAIN_DATA, one directory holds the whole install, sign-ins included.
async function eraseData(
    env: CliIo['env'],
    home: string,
    configDir: string,
): Promise<void> {
    const data = env.MAINTAIN_DATA
    const gone =
        data ?
            (await readdir(data)).map((entry) => join(data, entry))
        :   [home, configDir]
    for (const path of gone) {
        const full = absolute(path)
        // Outside a data directory, never take the whole home folder with it.
        if (full === '/' || (!data && full === homedir())) continue
        discard(full)
    }
}

export async function startProgram(
    io: CliIo,
    env: QueryEnv,
    options: StartOptions,
): Promise<number> {
    const { db, ctx, home, configDir } = env
    const web = await loadToken(ctx, configDir, io.env, home)
    let lock =
        options.pageOnly ? null : acquireLock(daemonLockPath(home), ctx.now())
    if (!options.pageOnly && !lock) {
        const first = await holder(home)
        if (first?.url) {
            io.out(`Already running since ${first.startedAt}.\n`)
            const { token } = web
            announce(io, options, await freshLink(io, first.url, token))
            return 0
        }
        if (first) {
            io.err(
                `${BRAND}: another daemon is already running (process ${first.pid}, since ${first.startedAt}) and has no page: stop it, then start again\n`,
            )
            return 1
        }
        lock = acquireLock(daemonLockPath(home), ctx.now())
        if (!lock) throw new UserError('another one is starting: try again')
    }

    const controller = new AbortController()
    const stop = (): void => controller.abort()
    process.on('SIGTERM', stop)
    process.on('SIGINT', stop)
    const journal = Boolean(io.env.JOURNAL_STREAM)
    const priority = { info: 6, warn: 4, error: 3 }
    const log = (level: Level, line: string): void =>
        io.out(
            `${journal ? `<${priority[level]}>` : `${ctx.now().toISOString()} ${level} `}${line}\n`,
        )
    // The sandbox hides the home folder, and cannot when an empty data volume has none yet.
    if (io.env.MAINTAIN_DATA && io.env.HOME)
        mkdirSync(io.env.HOME, { recursive: true })
    let server: Bun.Server<undefined> | null = null
    let erase = false
    let runner: Runner | null = null
    try {
        let link = ''
        const page: QueryEnv = {
            ...env,
            startWith: startCommand(io, options.port),
            // After the answer has left.
            erase: () => {
                erase = true
                setTimeout(stop, 200)
            },
        }
        server = listen({
            env: page,
            port: options.port,
            host: options.host,
            token: web.token,
            uiDir: embeddedUiDir(io.sourceDir),
            onLink: (path) => {
                link = path
            },
        })
        const url = addressOf(options.host, server.port ?? options.port)
        lock?.setUrl(url)
        if (lock) {
            await lowerPriority(ctx)
            runner = startRunner({
                env: {
                    db,
                    ctx,
                    home,
                    configDir,
                    detectors: DETECTORS,
                    load: () => ctx.load(),
                    fix: env.engine ? { engine: env.engine } : {},
                },
                signal: controller.signal,
                intervalMs: options.intervalMs,
                log,
            })
            page.runner = runner
        }
        announce(io, options, `${url}${link}`)
        if (runner) await runner.stopped
        else
            await new Promise<void>((resolve) => {
                controller.signal.addEventListener('abort', () => resolve())
            })
        return 0
    } finally {
        await server?.stop(true)
        lock?.release()
        process.off('SIGTERM', stop)
        process.off('SIGINT', stop)
        if (erase) {
            db.close()
            await eraseData(io.env, home, configDir)
            io.out('Everything this install held was deleted.\n')
        }
    }
}
