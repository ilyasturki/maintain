import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { basename, join } from 'node:path'
import { mkdirInTmp, mkdirSync } from '../core/disk.ts'
import type { Ctx, ExecOptions } from '../core/ctx.ts'
import { ownerFix } from '../core/policy.ts'
import type { FixEnv } from './env.ts'
import { vaultOf } from './git.ts'
import {
    OUTSIDE_ENV,
    type Outside,
    outsideOf,
    throughOutside,
} from './outside.ts'
import { programOf } from './proof.ts'
import { bwrapOf } from './separation.ts'
import {
    type Flake,
    type Tools,
    basics,
    flakeOf,
    systemBinds,
    toolBinds,
    toolsOn,
} from './view.ts'

const ENV_ALLOW = [
    'PATH',
    'LANG',
    'LC_ALL',
    'LC_CTYPE',
    'LOCALE_ARCHIVE',
    'TZ',
    'TMPDIR',
    'SSL_CERT_FILE',
    'NIX_SSL_CERT_FILE',
]

export type Handling = 'read' | 'write'

export function scratchDir(home: string, dir: string): string {
    if (dir === home || dir.startsWith(`${home}/`)) return `${dir}.scratch`
    const key = createHash('sha256').update(dir).digest('hex').slice(0, 16)
    return join(home, 'scratch', key)
}

// Made once, before any code of the app could put a link in the way.
export function openScratch(scratch: string): string {
    const home = join(scratch, 'home')
    if (!existsSync(scratch)) mkdirSync(home, { recursive: true })
    return home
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
    out.HOME = openScratch(scratch)
    out.CI = '1'
    return out
}

export function sandboxProbeArgv(): string[] {
    const cwd = mkdirInTmp('maintain-sandbox-probe', 'cwd')
    const scratch = mkdirInTmp('maintain-sandbox-probe', 'scratch')
    return bwrapArgv('/bin/sh', ['-c', 'true'], {
        cwd,
        scratch,
        tools: { show: [], links: [], path: '/bin', env: {} },
    })
}

const probed = new WeakMap<Ctx, Promise<boolean>>()

export function sandboxAvailable(ctx: Ctx): Promise<boolean> {
    let result = probed.get(ctx)
    if (!result) {
        result = Promise.resolve()
            .then(async () =>
                ctx.exec(await bwrapOf(ctx), sandboxProbeArgv(), {
                    timeoutMs: 10_000,
                }),
            )
            .then((r) => r.code === 0)
            .catch(() => false)
        probed.set(ctx, result)
        // A refusal is asked again: the computer may be allowed while the program runs.
        void result.then((works) => works || probed.delete(ctx))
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
        ?? (await ownerFix(env.ctx, env.configDir)).allowUnsandboxed
    return allowed ? null : NEEDS_SANDBOX
}

export type View = {
    cwd: string
    scratch: string
    tools: Tools
    source?: Record<string, string | undefined>
    binds?: readonly string[]
    // The app's code sees the history as `.git`; the tool's own git sees it where it is.
    vault?: string
    // Nix marks its lock file in the history: it gets one that forgets what is written.
    marks?: boolean
    handling?: Handling
    flake?: Flake
    filter?: boolean
    from?: string
}

export function bwrapArgv(
    cmd: string,
    args: readonly string[],
    view: View,
): string[] {
    const { cwd, scratch, tools, vault, handling, flake } = view
    const env = { ...tools.env, ...flake?.env, PATH: tools.path }
    if (flake?.env.PATH) env.PATH = `${flake.env.PATH}:${tools.path}`
    return [
        '--die-with-parent',
        '--new-session',
        '--unshare-user-try',
        '--unshare-pid',
        '--unshare-ipc',
        '--unshare-net',
        '--unshare-uts',
        '--unshare-cgroup-try',
        '--hostname',
        'app',
        '--cap-drop',
        'ALL',
        ...(view.filter ? ['--seccomp', '3'] : []),
        '--dev',
        '/dev',
        '--proc',
        '/proc',
        '--tmpfs',
        '/tmp',
        ...systemBinds(view.source ?? process.env),
        ...(flake ?
            [
                '--overlay-src',
                '/nix/store',
                '--overlay-src',
                flake.store,
                '--ro-overlay',
                '/nix/store',
            ]
        :   []),
        ...toolBinds(tools),
        handling === 'read' ? '--ro-bind' : '--bind',
        cwd,
        cwd,
        ...(!vault ? []
        : handling ? ['--ro-bind', vault, vault]
        : view.marks ?
            ['--overlay-src', vault, '--tmp-overlay', join(cwd, '.git')]
        :   ['--ro-bind', vault, join(cwd, '.git')]),
        '--bind',
        scratch,
        scratch,
        ...(view.binds ?? []),
        ...Object.entries(env).flatMap(([name, value]) => [
            '--setenv',
            name,
            value,
        ]),
        '--chdir',
        view.from ?? cwd,
        '--',
        cmd,
        ...args,
    ]
}

const SAID_LIMIT = 64_000_000
const CHANGE_LIMIT = 700_000_000

const NIX_SETTINGS =
    'experimental-features = nix-command flakes\nsandbox = true\nsandbox-fallback = false'

export function cloneCtx(
    env: FixEnv,
    options: {
        network: boolean
        sandbox: boolean
        scratch?: string
        outside?: Outside
        handling?: Handling
        // Programs outside the system that this command needs, the browser for one.
        programs?: string[]
        binds?: string[]
        files?: string[]
        // The folder a copy was made from: its history and its tools serve the copy too.
        copyOf?: string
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
            if (!options.sandbox || !opts.cwd || !scratch)
                return ctx.exec(cmd, args, {
                    ...opts,
                    env: clean,
                    cleanEnv: true,
                })
            clean.TMPDIR = '/tmp'
            clean.NIX_CONFIG = NIX_SETTINGS
            const nix = programOf(cmd, args) === 'nix'
            // Nix fetches what it builds with; what it then builds has no network of its own.
            const network = options.network || nix
            const way =
                network ?
                    throughOutside(
                        (options.outside ?? (await outsideOf(ctx))).dir,
                        opts.cwd,
                        cmd,
                        args,
                    )
                :   { binds: [], cmd, args }
            if (network) Object.assign(clean, OUTSIDE_ENV)
            const known = options.copyOf ?? opts.cwd
            const vault = vaultOf(known)
            const { binds, filter } = basics(env.home)
            let flake = options.handling ? null : flakeOf(env.home, known)
            if (flake) {
                const { flakeApps } = await ownerFix(env.ctx, env.configDir)
                if (!flakeApps?.includes(basename(known))) flake = null
            }
            return ctx.exec(
                await bwrapOf(ctx),
                bwrapArgv(way.cmd, way.args, {
                    cwd: opts.cwd,
                    scratch,
                    tools: toolsOn(process.env, options.programs),
                    binds: [
                        ...binds,
                        ...(options.files ?? []).flatMap((file) => [
                            '--ro-bind-try',
                            file,
                            file,
                        ]),
                        ...(options.binds ?? []),
                        ...way.binds,
                    ],
                    filter: filter !== undefined,
                    ...(network ? { from: '/tmp' } : {}),
                    ...(existsSync(vault) ? { vault, marks: nix } : {}),
                    ...(options.handling ? { handling: options.handling } : {}),
                    ...(flake ? { flake } : {}),
                }),
                {
                    ...opts,
                    env: clean,
                    cleanEnv: true,
                    untrustedOutput:
                        options.handling ? CHANGE_LIMIT : SAID_LIMIT,
                    ...(filter ? { fd3: filter } : {}),
                },
            )
        },
    }
}
