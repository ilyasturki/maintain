import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Ctx, ExecOptions } from '../core/ctx.ts'
import { allowsUnsandboxed } from '../core/policy.ts'
import type { FixEnv } from './env.ts'
import { vaultOf } from './git.ts'
import {
    OUTSIDE_ENV,
    type Outside,
    outsideOf,
    throughOutside,
} from './outside.ts'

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

const TOOLCHAINS = [
    'node',
    'npm',
    'pnpm',
    'yarn',
    'bun',
    'deno',
    'go',
    'cargo',
    'python3',
    'pip',
    'uv',
    'poetry',
    'ruby',
    'php',
    'java',
    'dotnet',
    'nix',
]

const HIDDEN_SYSTEM_DIRS = ['/run', '/mnt', '/media', '/srv']
const NEEDED_IN_RUN = ['/run/current-system', '/run/opengl-driver']
const NIX_SOCKET_DIR = '/nix/var/nix/daemon-socket'

function signInDirs(source: Record<string, string | undefined>): string[] {
    const home = source.HOME
    return [
        source.CLAUDE_CONFIG_DIR,
        source.CODEX_HOME,
        ...(home ?
            [
                '.claude',
                '.codex',
                '.config/claude',
                '.config/gh',
                '.ssh',
                '.gnupg',
            ].map((dir) => join(home, dir))
        :   []),
    ].filter((dir) => dir !== undefined)
}

export type Handling = 'read' | 'write'

const holds = (dir: string, inner: string): boolean =>
    dir === inner || inner.startsWith(`${dir}/`)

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
        ...(path ?? '')
            .split(':')
            .filter(
                (dir) =>
                    dir
                    && under(dir)
                    && TOOLCHAINS.some((name) => exists(join(dir, name))),
            ),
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
        realHome?: string
        maintainHome?: string
        path?: string
        nix?: boolean
        signIns?: readonly string[]
        binds?: readonly string[]
        // The app's code sees the history as `.git`; the tool's own git sees it where it is.
        vault?: string
        handling?: Handling
        exists?: (path: string) => boolean
        resolve?: (path: string) => string
    },
): string[] {
    const exists = options.exists ?? existsSync
    const resolveLink =
        options.resolve ?? ((path: string) => realpathSync(path))
    const signIns = options.signIns ?? []
    const hide = [
        ...(options.realHome ? [options.realHome] : []),
        ...(options.maintainHome ? [options.maintainHome] : []),
        ...HIDDEN_SYSTEM_DIRS.filter((dir) => exists(dir)),
        ...(options.nix || !exists(NIX_SOCKET_DIR) ? [] : [NIX_SOCKET_DIR]),
        ...signIns.filter(
            (dir) =>
                exists(dir)
                && !(options.realHome && holds(options.realHome, dir)),
        ),
    ]
    const tools = (
        options.realHome ?
            toolchainDirs(options.realHome, options.path, exists)
        :   []).filter((dir) => !signIns.some((inner) => holds(dir, inner)))
    const tmpTools = (options.path ?? '')
        .split(':')
        .filter((dir) => dir.startsWith('/tmp/') && exists(dir))
    return [
        '--die-with-parent',
        '--new-session',
        '--unshare-pid',
        '--unshare-ipc',
        '--unshare-net',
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
        ...NEEDED_IN_RUN.flatMap((dir) => ['--ro-bind-try', dir, dir]),
        ...tmpTools.flatMap((dir) => ['--ro-bind', dir, dir]),
        ...tools.flatMap((dir) => ['--ro-bind', resolveLink(dir), dir]),
        options.handling === 'read' ? '--ro-bind' : '--bind',
        options.cwd,
        options.cwd,
        ...(options.vault ?
            [
                '--ro-bind',
                options.vault,
                options.handling ? options.vault : join(options.cwd, '.git'),
            ]
        :   []),
        '--bind',
        options.scratch,
        options.scratch,
        ...(options.binds ?? []),
        '--chdir',
        options.binds ? '/tmp' : options.cwd,
        '--',
        cmd,
        ...args,
    ]
}

export function cloneCtx(
    env: FixEnv,
    options: {
        network: boolean
        sandbox: boolean
        scratch?: string
        nix?: boolean
        outside?: Outside
        handling?: Handling
    },
): Ctx {
    const { ctx } = env
    return {
        ...ctx,
        async exec(cmd, args, given: ExecOptions = {}) {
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
            const way =
                options.network ?
                    throughOutside(
                        (options.outside ?? (await outsideOf(ctx))).dir,
                        opts.cwd,
                        cmd,
                        args,
                    )
                :   { binds: undefined, cmd, args }
            if (options.network) Object.assign(clean, OUTSIDE_ENV)
            return ctx.exec(
                'bwrap',
                bwrapArgv(way.cmd, way.args, {
                    cwd: opts.cwd,
                    scratch: scratch as string,
                    realHome: home,
                    maintainHome: env.home,
                    path: clean.PATH,
                    signIns: signInDirs(process.env),
                    ...(existsSync(vaultOf(opts.cwd)) ?
                        { vault: vaultOf(opts.cwd) }
                    :   {}),
                    ...(options.handling ? { handling: options.handling } : {}),
                    nix: options.nix ?? existsSync(join(opts.cwd, 'flake.nix')),
                    ...(way.binds ? { binds: way.binds } : {}),
                }),
                { ...opts, env: clean, cleanEnv: true },
            )
        },
    }
}
