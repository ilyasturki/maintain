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

type Tip = { ref: string; sha: string; local: boolean }

async function remoteTip(ctx: Ctx, app: App): Promise<string | null> {
    try {
        const out = await git(ctx, app, [
            'ls-remote',
            'origin',
            `refs/heads/${app.defaultBranch}`,
        ])
        const sha = out?.split(/\s+/)[0]
        return sha && /^[0-9a-f]{40}$/i.test(sha) ? sha : null
    } catch {
        return null
    }
}

async function head(ctx: Ctx, app: App): Promise<Tip | null> {
    const remote = await remoteTip(ctx, app)
    if (remote) {
        const known = await git(ctx, app, [
            'cat-file',
            '-e',
            `${remote}^{commit}`,
        ])
        if (known !== null) return { ref: remote, sha: remote, local: true }
        return { ref: remote, sha: remote, local: false }
    }
    for (const ref of [`origin/${app.defaultBranch}`, app.defaultBranch]) {
        const sha = await git(ctx, app, ['rev-parse', ref])
        if (sha) return { ref, sha, local: true }
    }
    return null
}

async function viaGh(
    ctx: Ctx,
    app: App,
    args: string[],
): Promise<string | null> {
    try {
        const repo = await githubRepo(app, ctx)
        if (!repo) return null
        return (
            await gh(ctx, [
                'api',
                ...args.map((a) => a.replace('{repo}', repo)),
            ])
        ).trim()
    } catch {
        return null
    }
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
        const file =
            tip.local ?
                await git(ctx, app, ['show', `${tip.ref}:package.json`])
            :   await viaGh(ctx, app, [
                    'repos/{repo}/contents/package.json?ref=' + tip.sha,
                    '-H',
                    'Accept: application/vnd.github.raw',
                ])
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
        const since =
            tip.local ?
                await git(ctx, app, [
                    'log',
                    '-1',
                    '--format=%cI',
                    `-G"version"\\s*:\\s*"${escaped}"`,
                    tip.ref,
                    '--',
                    'package.json',
                ])
            :   await viaGh(ctx, app, [
                    `repos/{repo}/commits/${tip.sha}`,
                    '--jq',
                    '.commit.committer.date',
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
    const first =
        tip.local ?
            await git(ctx, app, [
                'log',
                '--reverse',
                '--format=%cI',
                `${deployed}..${tip.ref}`,
            ])
        :   await viaGh(ctx, app, [
                `repos/{repo}/compare/${deployed}...${tip.sha}`,
                '--jq',
                '.commits[0].commit.committer.date',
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
