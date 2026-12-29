import { readdir } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, resolve as absolute } from 'node:path'
import { mkdirSync } from '../core/disk.ts'
import type { QueryEnv } from '../api/queries.ts'
import {
    type ServerOptions,
    embeddedUiDir,
    startServer,
} from '../api/server.ts'
import { loadToken } from '../api/token.ts'
import { createTrials } from '../api/trials.ts'
import { BRAND } from '../core/brand.ts'
import { discard } from '../core/discard.ts'
import { ConfigError, UserError } from '../core/errors.ts'
import { stopSignIn } from '../agent/sign-in.ts'
import { readGithubApp } from '../core/github-app.ts'
import { trialAddress } from '../core/settings.ts'
import { loadGlobalSettings } from '../daemon/global.ts'
import {
    type LockInfo,
    acquireLock,
    daemonLockPath,
    readLock,
} from '../daemon/lock.ts'
import { lowerPriority } from '../daemon/priority.ts'
import { type Level, type Runner, startRunner } from '../daemon/runner.ts'
import { setToldOf } from '../daemon/woken.ts'
import { DETECTORS } from '../detectors/index.ts'
import { alwaysDry, fromSource, isService } from './mode.ts'
import type { CliIo } from './run.ts'
import { liveCommand, signInCommand, startCommand } from './unit.ts'

export type StartOptions = {
    port: number
    host: string
    intervalMs: number
    open: boolean
    pageOnly: boolean
    // The port was not asked for, so a dry run beside a live one takes another.
    anyPort: boolean
    // Called once a signal ends it properly.
    onSignals(): void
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

async function forReal(
    io: CliIo,
    options: StartOptions,
    configDir: string,
): Promise<string> {
    if (!isService(io) && !io.env.MAINTAIN_DATA) return liveCommand(io, options)
    return (await alwaysDry(io, configDir)) ?
            `take dryRun = true out of ${join(configDir, 'config.toml')} and restart it`
        :   'take --dry-run out of its command and restart it'
}

// Beside invented apps, starting for real would open the real data instead.
async function realLine(
    io: CliIo,
    options: StartOptions,
    configDir: string,
): Promise<string> {
    return io.env.MAINTAIN_SAMPLE ?
            ''
        :   `To start it for real: ${await forReal(io, options, configDir)}\n`
}

async function announce(
    io: CliIo,
    options: StartOptions,
    address: string,
    configDir: string,
): Promise<void> {
    // A dry run is not what the public address leads to.
    const told = io.ctx.dry ? address : await atBaseUrl(io, configDir, address)
    io.out(
        io.ctx.dry ?
            `${BRAND} is running dry: nothing will change, whatever you press. Open ${address}\n${await realLine(io, options, configDir)}`
        :   `${BRAND} is running. Open ${told}\n`,
    )
    if (options.open && hasBrowser(io)) openBrowser(io, address)
}

// Behind a proxy or in a container, the address here is not the one a person opens.
async function atBaseUrl(
    io: CliIo,
    configDir: string,
    address: string,
): Promise<string> {
    const settings = await loadGlobalSettings(io.ctx, configDir).catch(
        () => null,
    )
    return settings?.baseUrl ?
            `${settings.baseUrl}${new URL(address).pathname}`
        :   address
}

// The option that starts it again the way it runs now, when it needs one.
async function startedAs(
    io: CliIo,
    configDir: string,
): Promise<'--live' | '--dry-run' | undefined> {
    const dryAlone = fromSource(io) || (await alwaysDry(io, configDir))
    if (io.ctx.dry) return dryAlone ? undefined : '--dry-run'
    return dryAlone ? '--live' : undefined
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

function listen(
    options: ServerOptions,
    anyPort: boolean,
): ReturnType<typeof startServer> {
    try {
        return startServer(options)
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EADDRINUSE') throw error
        if (anyPort) return startServer({ ...options, port: 0 })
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

async function trialsAt(
    io: CliIo,
    configDir: string,
    log: (level: Level, line: string) => void,
): Promise<string | null> {
    try {
        return trialAddress(await loadGlobalSettings(io.ctx, configDir))
    } catch (error) {
        if (!(error instanceof ConfigError)) throw error
        log('warn', `${error.message}. Until then no change can be tried`)
        return null
    }
}

export async function startProgram(
    io: CliIo,
    env: QueryEnv,
    options: StartOptions,
): Promise<number> {
    const { db, ctx, home, configDir } = env
    const web = await loadToken(ctx, configDir, io.env, home)
    const works = !options.pageOnly && !ctx.dry
    let lock = works ? acquireLock(daemonLockPath(home), ctx.now()) : null
    if (works && !lock) {
        const first = await holder(home)
        if (first?.url) {
            io.out(`Already running since ${first.startedAt}.\n`)
            const { token } = web
            await announce(
                io,
                options,
                await freshLink(io, first.url, token),
                configDir,
            )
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

    // Without the App nothing is told any more, so GitHub is asked as often as before.
    if (works && !(await readGithubApp(ctx, home))) setToldOf(db, null)

    const controller = new AbortController()
    const stop = (): void => controller.abort()
    process.on('SIGTERM', stop)
    process.on('SIGINT', stop)
    // A closed terminal would leave the copy behind.
    if (ctx.dry) process.on('SIGHUP', stop)
    options.onSignals()
    const journal = Boolean(io.env.JOURNAL_STREAM)
    const priority = { info: 6, warn: 4, error: 3 }
    const log = (level: Level, line: string): void =>
        io.out(
            `${journal ? `<${priority[level]}>` : `${ctx.now().toISOString()} ${level} `}${line}\n`,
        )
    // The sandbox hides the home folder, and cannot when an empty data volume has none yet.
    if (!ctx.dry && io.env.MAINTAIN_DATA && io.env.HOME)
        mkdirSync(io.env.HOME, { recursive: true })
    let page: QueryEnv | null = null
    let server: ReturnType<typeof startServer> | null = null
    let erase = false
    let runner: Runner | null = null
    try {
        let link = ''
        const as = await startedAs(io, configDir)
        page = {
            ...env,
            hosted: Boolean(io.env.MAINTAIN_DATA),
            startWith: startCommand(io, options.port, as),
            signInWith: signInCommand(io, options.port, as),
            // After the answer has left.
            erase: () => {
                erase = true
                setTimeout(stop, 200)
            },
        }
        page.trials = createTrials(page, await trialsAt(io, configDir, log))
        server = listen(
            {
                env: page,
                port: options.port,
                host: options.host,
                token: web.token,
                uiDir: io.env.MAINTAIN_UI ?? embeddedUiDir(io.sourceDir),
                onLink: (path) => {
                    link = path
                },
            },
            Boolean(ctx.dry) && options.anyPort,
        )
        const url = addressOf(options.host, server.port ?? options.port)
        lock?.setUrl(url)
        if (!ctx.dry && isService(io) && (await alwaysDry(io, configDir)))
            log(
                'warn',
                `dryRun = true in ${join(configDir, 'config.toml')} is not followed: --live in the command of this service wins over it. Take --live out of its ExecStart, then restart it`,
            )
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
        await announce(io, options, `${url}${link}`, configDir)
        if (runner) await runner.stopped
        else if (!controller.signal.aborted)
            await new Promise<void>((resolve) => {
                controller.signal.addEventListener('abort', () => resolve())
            })
        return 0
    } finally {
        stopSignIn(db)
        await page?.trials?.close()
        await server?.stop(true)
        lock?.release()
        // Signalled again, a dry run would leave its copy behind.
        if (!ctx.dry) {
            process.off('SIGTERM', stop)
            process.off('SIGINT', stop)
        }
        if (erase) {
            db.close()
            await eraseData(io.env, home, configDir)
            io.out('Everything this install held was deleted.\n')
        }
    }
}
