import type { Ctx } from '../../core/ctx.ts'
import type { Compare } from '../../core/prod-config.ts'
import type { App } from '../../core/registry.ts'
import { githubRepo, gh } from '../ci/gh.ts'

export type RepoSide = {
    value: string
    shownAs: string
    sinceIso: string | null
    sha: string
    green: boolean | null
}

async function git(ctx: Ctx, app: App, args: string[]): Promise<string | null> {
    const result = await ctx.exec('git', args, {
        cwd: app.path,
        timeoutMs: 15_000,
    })
    return result.code === 0 ? result.stdout.trim() : null
}

async function head(
    ctx: Ctx,
    app: App,
): Promise<{ ref: string; sha: string } | null> {
    for (const ref of [`origin/${app.defaultBranch}`, app.defaultBranch]) {
        const sha = await git(ctx, app, ['rev-parse', ref])
        if (sha) return { ref, sha }
    }
    return null
}

async function ciGreen(
    ctx: Ctx,
    app: App,
    sha: string,
): Promise<boolean | null> {
    try {
        const repo = await githubRepo(app, ctx)
        if (!repo) return null
        const text = await gh(ctx, [
            'run',
            'list',
            '--repo',
            repo,
            '--commit',
            sha,
            '--limit',
            '20',
            '--json',
            'status,conclusion',
        ])
        const runs = JSON.parse(text) as {
            status: string
            conclusion: string
        }[]
        if (runs.length === 0) return null
        if (runs.some((r) => r.status !== 'completed')) return false
        return runs.every((r) =>
            ['success', 'skipped', 'neutral'].includes(r.conclusion),
        )
    } catch {
        return null
    }
}

export async function repoSide(
    ctx: Ctx,
    app: App,
    compare: Compare,
    deployed: string,
): Promise<RepoSide | null> {
    const tip = await head(ctx, app)
    if (!tip) return null
    if (compare === 'package') {
        const file = await git(ctx, app, ['show', `${tip.ref}:package.json`])
        if (!file) return null
        let value: string
        try {
            const parsed = JSON.parse(file) as { version?: unknown }
            if (typeof parsed.version !== 'string') return null
            value = parsed.version
        } catch {
            return null
        }
        const escaped = value.replaceAll('.', '\\.')
        const since = await git(ctx, app, [
            'log',
            '-1',
            '--format=%cI',
            `-G"version"\\s*:\\s*"${escaped}"`,
            tip.ref,
            '--',
            'package.json',
        ])
        return {
            value,
            shownAs: value,
            sinceIso: since || null,
            sha: tip.sha,
            green: await ciGreen(ctx, app, tip.sha),
        }
    }
    if (!/^[0-9a-f]{7,40}$/i.test(deployed)) return null
    const first = await git(ctx, app, [
        'log',
        '--reverse',
        '--format=%cI',
        `${deployed}..${tip.ref}`,
    ])
    return {
        value: tip.sha,
        shownAs: tip.sha.slice(0, 7),
        sinceIso: first?.split('\n')[0] || null,
        sha: tip.sha,
        green: await ciGreen(ctx, app, tip.sha),
    }
}

export function sameVersion(
    compare: Compare,
    deployed: string,
    repo: string,
): boolean {
    if (compare === 'package')
        return deployed.replace(/^v/, '') === repo.replace(/^v/, '')
    return (
        deployed.length >= 7
        && (repo.startsWith(deployed) || deployed.startsWith(repo))
    )
}
