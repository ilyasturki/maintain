import type { Ctx } from '../../core/ctx.ts'
import type { App } from '../../core/registry.ts'
import { DAY_MS } from './gh.ts'

export async function trackedFiles(
    app: App,
    ctx: Ctx,
    pathspecs: string[] = [],
): Promise<string[]> {
    const flags = pathspecs.length > 0 ? ['-co', '--exclude-standard'] : []
    const result = await ctx.exec(
        'git',
        ['ls-files', '-z', ...flags, '--', ...pathspecs],
        {
            cwd: app.path,
            timeoutMs: 30_000,
        },
    )
    if (result.code !== 0) return []
    return result.stdout.split('\0').filter(Boolean)
}

export async function workflowFiles(app: App, ctx: Ctx): Promise<string[]> {
    return (await trackedFiles(app, ctx, ['.github/workflows'])).filter(
        (file) => /^\.github\/workflows\/[^/]+\.ya?ml$/.test(file),
    )
}

export async function commitsSince(
    app: App,
    ctx: Ctx,
    days: number,
): Promise<number> {
    const remoteRef = `origin/${app.defaultBranch}`
    const hasRemote = await ctx.exec(
        'git',
        ['rev-parse', '--verify', '-q', remoteRef],
        {
            cwd: app.path,
        },
    )
    const result = await ctx.exec(
        'git',
        [
            'log',
            `--since=${new Date(ctx.now().getTime() - days * DAY_MS).toISOString()}`,
            '--format=%H',
            hasRemote.code === 0 ? remoteRef : app.defaultBranch,
        ],
        { cwd: app.path, timeoutMs: 30_000 },
    )
    return result.code === 0 ?
            result.stdout.split('\n').filter(Boolean).length
        :   0
}
