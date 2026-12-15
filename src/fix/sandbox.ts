import { existsSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import type { Ctx, ExecOptions } from '../core/ctx.ts'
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

const SECRET_DIRS = ['.ssh', '.gnupg', '.aws', '.config/gh', '.config/claude']

export function scratchHome(env: FixEnv): string {
    const dir = join(env.home, 'scratch', 'home')
    mkdirSync(dir, { recursive: true })
    return dir
}

export function commandEnv(
    env: FixEnv,
    extra: Record<string, string | undefined> = {},
    source: Record<string, string | undefined> = process.env,
): Record<string, string> {
    const out: Record<string, string> = {}
    for (const key of ENV_ALLOW) {
        const value = source[key]
        if (value !== undefined) out[key] = value
    }
    for (const [key, value] of Object.entries(extra))
        if (value !== undefined) out[key] = value
    out.HOME = scratchHome(env)
    out.CI = '1'
    return out
}

const PROBE_ARGV = [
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
    'true',
]

const probed = new WeakMap<Ctx, Promise<boolean>>()

export function sandboxAvailable(ctx: Ctx): Promise<boolean> {
    let result = probed.get(ctx)
    if (!result) {
        result = ctx
            .exec('bwrap', PROBE_ARGV, { timeoutMs: 10_000 })
            .then((r) => r.code === 0)
            .catch(() => false)
        probed.set(ctx, result)
    }
    return result
}

export async function sandboxActive(env: FixEnv): Promise<boolean> {
    return env.sandbox ?? (await sandboxAvailable(env.ctx))
}

export function bwrapArgv(
    cmd: string,
    args: readonly string[],
    options: {
        cwd: string
        scratch: string
        network: boolean
        realHome?: string
        exists?: (path: string) => boolean
    },
): string[] {
    const exists = options.exists ?? existsSync
    const hidden: string[] = []
    if (options.realHome)
        for (const dir of SECRET_DIRS) {
            const path = join(options.realHome, dir)
            if (exists(path)) hidden.push('--tmpfs', path)
        }
    return [
        '--die-with-parent',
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
        ...hidden,
        '--bind',
        options.cwd,
        options.cwd,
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
    options: { network: boolean; sandbox: boolean },
): Ctx {
    const { ctx } = env
    return {
        ...ctx,
        exec(cmd, args, opts: ExecOptions = {}) {
            const clean = commandEnv(env, opts.env)
            if (!options.sandbox || !opts.cwd)
                return ctx.exec(cmd, args, {
                    ...opts,
                    env: clean,
                    cleanEnv: true,
                })
            clean.TMPDIR = '/tmp'
            return ctx.exec(
                'bwrap',
                bwrapArgv(cmd, args, {
                    cwd: opts.cwd,
                    scratch: scratchHome(env),
                    network: options.network,
                    realHome: process.env.HOME,
                }),
                { ...opts, env: clean, cleanEnv: true },
            )
        },
    }
}
