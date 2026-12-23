import { existsSync } from 'node:fs'
import { safeGit } from '../core/git.ts'
import type { ExecResult } from '../core/ctx.ts'
import { CI_ENV, FixError, type FixEnv } from './env.ts'

export const OWN_EMAIL = 'maintain@localhost'

const IDENTITY = {
    GIT_AUTHOR_NAME: 'maintain',
    GIT_AUTHOR_EMAIL: OWN_EMAIL,
    GIT_COMMITTER_NAME: 'maintain',
    GIT_COMMITTER_EMAIL: OWN_EMAIL,
}

const ONLINE = new Set(['fetch', 'push', 'ls-remote'])

// `dir` is where the app's code runs and writes. The history is kept out of its reach.
export const vaultOf = (dir: string): string => `${dir}.git`
export const stillOf = (dir: string): string => `${dir}.still`
export const folderOf = (still: string): string => still.replace(/\.still$/, '')

type Options = {
    input?: string | Uint8Array
    timeoutMs?: number
    extra?: Record<string, string>
}

export async function git(
    env: FixEnv,
    dir: string,
    args: string[],
    opts: Options = {},
): Promise<ExecResult> {
    const vault = vaultOf(dir)
    if (!existsSync(vault))
        return {
            code: 128,
            stdout: '',
            stderr: 'the tool holds no history of this app yet',
            timedOut: false,
        }
    // Bare: git refuses here every command that would touch a folder.
    return await safeGit(env.ctx, vault, ['--bare', ...args], {
        extra: { ...CI_ENV, ...IDENTITY, ...opts.extra },
        credentials: ONLINE.has(args[0] as string),
        input: opts.input,
        timeoutMs: opts.timeoutMs ?? 120_000,
    })
}

export async function gitOut(
    env: FixEnv,
    dir: string,
    args: string[],
    opts: Options = {},
): Promise<string> {
    const result = await git(env, dir, args, opts)
    if (result.code !== 0)
        throw new FixError(
            `git ${args[0]} failed: ${(result.stderr || result.stdout).trim().slice(0, 400)}`,
        )
    return result.stdout.trim()
}

export function readOwner(
    env: Pick<FixEnv, 'ctx'>,
    appPath: string,
    args: string[],
): Promise<ExecResult> {
    return safeGit(env.ctx, appPath, ['--no-optional-locks', ...args], {
        extra: { ...CI_ENV, ...IDENTITY },
        timeoutMs: 120_000,
    })
}

export async function readOwnerOut(
    env: FixEnv,
    appPath: string,
    args: string[],
): Promise<string | null> {
    const result = await readOwner(env, appPath, args)
    return result.code === 0 ? result.stdout.trim() : null
}
