import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Ctx, ExecOptions } from '../core/ctx.ts'
import { allowsUnsandboxed } from '../core/policy.ts'
import type { FixEnv } from './env.ts'

const ENV_ALLOW = [
    'PATH',
    'LANG',
    'LC_ALL',
    'LC_CTYPE',
    'TZ',
    'TMPDIR',
    'SSL_CERT_FILE',
    'NIX_SSL_CERT_FILE',
    'NIX_PATH',
    'NIX_REMOTE',
    'NIX_PROFILES',
]

const TOOLCHAIN_DIRS = [
    '.rustup',
    '.volta',
    '.nvm',
    '.asdf',
    '.pyenv',
    '.rbenv',
    '.local/share/fnm',
    '.local/share/mise',
]

const HIDDEN_SYSTEM_DIRS = [
    '/run/user',
    '/run/podman',
    '/mnt',
    '/media',
    '/srv',
]
const HIDDEN_SOCKETS = ['/run/docker.sock', '/var/run/docker.sock']

export function scratchDir(home: string, dir: string): string {
    if (dir === home || dir.startsWith(`${home}/`)) return `${dir}.scratch`
    const key = createHash('sha256').update(dir).digest('hex').slice(0, 16)
    return join(home, 'scratch', key)
}

export function scratchHome(scratch: string): string {
    const dir = join(scratch, 'home')
    mkdirSync(dir, { recursive: true })
    return dir
}

export function commandEnv(
    env: FixEnv,
    extra: Record<string, string | undefined> = {},
    source: Record<string, string | undefined> = process.env,
    scratch = scratchDir(env.home, join(env.home, 'work', 'default')),
): Record<string, string> {
    const out: Record<string, string> = {}
    for (const key of ENV_ALLOW) {
        const value = source[key]
        if (value !== undefined) out[key] = value
    }
    for (const [key, value] of Object.entries(extra))
        if (value !== undefined) out[key] = value
    out.HOME = scratchHome(scratch)
    out.CI = '1'
    return out
}

export function sandboxProbeArgv(): string[] {
    const dir = join(tmpdir(), 'maintain-sandbox-probe')
    const cwd = join(dir, 'cwd')
    const scratch = join(dir, 'scratch')
    mkdirSync(cwd, { recursive: true })
    mkdirSync(scratch, { recursive: true })
    return bwrapArgv('/bin/sh', ['-c', 'true'], {
        cwd,
        scratch,
        network: false,
        realHome: process.env.HOME,
        path: process.env.PATH,
    })
}

const probed = new WeakMap<Ctx, Promise<boolean>>()

export function sandboxAvailable(ctx: Ctx): Promise<boolean> {
    let result = probed.get(ctx)
    if (!result) {
        result = Promise.resolve()
            .then(() =>
                ctx.exec('bwrap', sandboxProbeArgv(), { timeoutMs: 10_000 }),
            )
            .then((r) => r.code === 0)
            .catch(() => false)
        probed.set(ctx, result)
    }
    return result
}

export async function sandboxActive(env: FixEnv): Promise<boolean> {
    return env.sandbox ?? (await sandboxAvailable(env.ctx))
}

export const NEEDS_SANDBOX =
    'needs the sandbox: install bubblewrap (bwrap), or set allowUnsandboxed = true under [fix] in config.toml to run the repo code without one'

export async function sandboxRefusal(env: FixEnv): Promise<string | null> {
    if (await sandboxActive(env)) return null
    const allowed =
        env.allowUnsandboxed
        ?? (await allowsUnsandboxed(env.ctx, env.configDir))
    return allowed ? null : NEEDS_SANDBOX
}

export function sandboxPath(
    realHome: string,
    path: string | undefined,
    resolve: (path: string) => string = realpathSync,
): string | undefined {
    if (path === undefined) return undefined
    const under = (dir: string): boolean =>
        dir === realHome || dir.startsWith(`${realHome}/`)
    return path
        .split(':')
        .map((dir) => {
            if (!dir || !under(dir)) return dir
            try {
                const real = resolve(dir)
                return under(real) ? dir : real
            } catch {
                return dir
            }
        })
        .join(':')
}

export function toolchainDirs(
    realHome: string,
    path: string | undefined,
    exists: (path: string) => boolean = existsSync,
): string[] {
    const under = (dir: string): boolean =>
        dir !== realHome && dir.startsWith(`${realHome}/`)
    const found = [
        ...(path ?? '').split(':').filter((dir) => dir && under(dir)),
        ...TOOLCHAIN_DIRS.map((dir) => join(realHome, dir)),
    ]
    return [...new Set(found)].filter((dir) => exists(dir))
}

export function bwrapArgv(
    cmd: string,
    args: readonly string[],
    options: {
        cwd: string
        scratch: string
        network: boolean
        realHome?: string
        maintainHome?: string
        path?: string
        exists?: (path: string) => boolean
        resolve?: (path: string) => string
    },
): string[] {
    const exists = options.exists ?? existsSync
    const resolveLink =
        options.resolve ?? ((path: string) => realpathSync(path))
    const hide = [
        ...(options.realHome ? [options.realHome] : []),
        ...(options.maintainHome ? [options.maintainHome] : []),
        ...HIDDEN_SYSTEM_DIRS.filter((dir) => exists(dir)),
    ]
    const sockets = HIDDEN_SOCKETS.filter((file) => exists(file))
    const tools =
        options.realHome ?
            toolchainDirs(options.realHome, options.path, exists)
        :   []
    const tmpTools = (options.path ?? '')
        .split(':')
        .filter((dir) => dir.startsWith('/tmp/') && exists(dir))
    return [
        '--die-with-parent',
        '--new-session',
        '--unshare-pid',
        '--unshare-ipc',
        ...(options.network ? [] : ['--unshare-net']),
        '--ro-bind',
        '/',
        '/',
        '--dev',
        '/dev',
        '--proc',
        '/proc',
        '--tmpfs',
        '/tmp',
        ...hide.flatMap((dir) => ['--tmpfs', dir]),
        ...sockets.flatMap((file) => ['--ro-bind', '/dev/null', file]),
        ...tmpTools.flatMap((dir) => ['--ro-bind', dir, dir]),
        ...tools.flatMap((dir) => ['--ro-bind', resolveLink(dir), dir]),
        '--bind',
        options.cwd,
        options.cwd,
        ...(exists(join(options.cwd, '.git')) ?
            ['--ro-bind', join(options.cwd, '.git'), join(options.cwd, '.git')]
        :   []),
        '--bind',
        options.scratch,
        options.scratch,
        '--chdir',
        options.cwd,
        '--',
        cmd,
        ...args,
    ]
}

export function cloneCtx(
    env: FixEnv,
    options: { network: boolean; sandbox: boolean; scratch?: string },
): Ctx {
    const { ctx } = env
    return {
        ...ctx,
        exec(cmd, args, given: ExecOptions = {}) {
            const opts = env.signal ? { signal: env.signal, ...given } : given
            const scratch =
                options.scratch
                ?? (opts.cwd ? scratchDir(env.home, opts.cwd) : undefined)
            const clean = commandEnv(env, opts.env, process.env, scratch)
            if (options.sandbox && !opts.cwd)
                throw new Error('a sandboxed command needs a cwd')
            if (!options.sandbox || !opts.cwd)
                return ctx.exec(cmd, args, {
                    ...opts,
                    env: clean,
                    cleanEnv: true,
                })
            clean.TMPDIR = '/tmp'
            const home = process.env.HOME
            if (home && clean.PATH !== undefined)
                clean.PATH = sandboxPath(home, clean.PATH) ?? clean.PATH
            mkdirSync(scratch as string, { recursive: true })
            return ctx.exec(
                'bwrap',
                bwrapArgv(cmd, args, {
                    cwd: opts.cwd,
                    scratch: scratch as string,
                    network: options.network,
                    realHome: process.env.HOME,
                    maintainHome: env.home,
                    path: clean.PATH,
                }),
                { ...opts, env: clean, cleanEnv: true },
            )
        },
    }
}
