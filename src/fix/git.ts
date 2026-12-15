import { safeGit } from '../core/git.ts'
import type { ExecResult } from '../core/ctx.ts'
import { CI_ENV, FixError, type FixEnv } from './env.ts'
import { assertConfigUnchanged } from './gitconfig.ts'

const IDENTITY = {
    GIT_AUTHOR_NAME: 'maintain',
    GIT_AUTHOR_EMAIL: 'maintain@localhost',
    GIT_COMMITTER_NAME: 'maintain',
    GIT_COMMITTER_EMAIL: 'maintain@localhost',
}

export async function git(
    env: FixEnv,
    cwd: string,
    args: string[],
    opts: { input?: string; timeoutMs?: number } = {},
): Promise<ExecResult> {
    assertConfigUnchanged(cwd)
    return await safeGit(env.ctx, cwd, args, {
        extra: { ...CI_ENV, ...IDENTITY },
        credentials: true,
        input: opts.input,
        timeoutMs: opts.timeoutMs ?? 120_000,
    })
}

export async function gitOut(
    env: FixEnv,
    cwd: string,
    args: string[],
): Promise<string> {
    const result = await git(env, cwd, args)
    if (result.code !== 0)
        throw new FixError(
            `git ${args.join(' ')} failed: ${(result.stderr || result.stdout).trim().slice(0, 400)}`,
        )
    return result.stdout.trim()
}

export function readOwner(
    env: FixEnv,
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
