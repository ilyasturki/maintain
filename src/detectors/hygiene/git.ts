import type { Ctx } from '../../core/ctx.ts'
import { safeGit } from '../../core/git.ts'
import type { App } from '../../core/registry.ts'

export async function git(
    ctx: Ctx,
    app: App,
    args: string[],
): Promise<string | null> {
    // The folder someone works in is read, never written: not even its index.
    const result = await safeGit(ctx, app.path, [
        '--no-optional-locks',
        ...args,
    ])
    return result.code === 0 ? result.stdout : null
}

export async function hasOrigin(ctx: Ctx, app: App): Promise<boolean> {
    return (await git(ctx, app, ['remote', 'get-url', 'origin'])) !== null
}

export async function remoteBranchRef(
    ctx: Ctx,
    app: App,
): Promise<string | null> {
    const ref = `origin/${app.defaultBranch}`
    return (
            (await git(ctx, app, ['rev-parse', '--verify', '-q', ref])) === null
        ) ?
            null
        :   ref
}

export async function lastCommitTime(ctx: Ctx, app: App): Promise<Date | null> {
    const out = await git(ctx, app, [
        'log',
        '-1',
        '--format=%ct',
        app.defaultBranch,
    ])
    const seconds = Number(out?.trim())
    return out && Number.isFinite(seconds) && seconds > 0 ?
            new Date(seconds * 1000)
        :   null
}
