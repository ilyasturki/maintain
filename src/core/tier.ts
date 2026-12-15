import type { Ctx } from './ctx.ts'
import type { Tier } from './types.ts'

const DORMANT_DAYS = 90

export type TierSignals = {
    lastCommitDays: number | null
    commitsLast30Days: number
    deployConfigs: string[]
    dockerfile: boolean
    homepage: string | null
    deployRun: { workflow: string; at: string } | null
    namedBy: string | null
}

export type TierGuess = { tier: Tier; reasons: string[] }

export function guessTier(signals: TierSignals): TierGuess {
    const reasons: string[] = []
    if (signals.deployConfigs.length > 0)
        reasons.push(`deploy config ${signals.deployConfigs.join(', ')}`)
    if (signals.dockerfile) reasons.push('has a Dockerfile')
    if (signals.deployRun)
        reasons.push(
            `${signals.deployRun.workflow} ran on ${signals.deployRun.at.slice(0, 10)}`,
        )
    if (signals.homepage) reasons.push(`homepage ${signals.homepage}`)
    if (signals.namedBy)
        reasons.push(`${signals.namedBy} uses it as a nix input`)
    const dormant =
        signals.lastCommitDays === null
        || signals.lastCommitDays >= DORMANT_DAYS
    if (dormant && !signals.deployRun)
        return {
            tier: 'archived',
            reasons: [
                signals.lastCommitDays === null ?
                    'no commit yet'
                :   `no commit for ${signals.lastCommitDays} ${signals.lastCommitDays === 1 ? 'day' : 'days'}`,
            ],
        }
    if (reasons.length > 0) return { tier: 'prod', reasons }
    return {
        tier: 'side',
        reasons: [
            signals.commitsLast30Days > 0 ?
                `${signals.commitsLast30Days} ${signals.commitsLast30Days === 1 ? 'commit' : 'commits'} in the last 30 days`
            :   `last commit ${signals.lastCommitDays} ${signals.lastCommitDays === 1 ? 'day' : 'days'} ago`,
            'no sign of a deployment',
        ],
    }
}

const DEPLOY_FILES = [
    'railway.json',
    'railway.toml',
    'fly.toml',
    'vercel.json',
    'netlify.toml',
    'render.yaml',
    'wrangler.toml',
    'wrangler.json',
    'wrangler.jsonc',
    'Procfile',
    'app.yaml',
]

export type TierOrigin = {
    repo: string | null
    homepage: string | null
    namedBy: string | null
}

const DEPLOY_WORKFLOW = /(?:release|deploy)[^/]*\.ya?ml$/i

export async function githubSignals(
    ctx: Ctx,
    repo: string,
): Promise<{
    homepage: string | null
    runs: { path: string; at: string }[]
}> {
    const read = async <T>(path: string): Promise<T | null> => {
        try {
            const result = await ctx.exec('gh', ['api', path], {
                timeoutMs: 15_000,
            })
            return result.code === 0 ? (JSON.parse(result.stdout) as T) : null
        } catch {
            return null
        }
    }
    const info = await read<{ homepage?: string | null }>(`repos/${repo}`)
    const runs = await read<{
        workflow_runs?: { path: string; created_at: string }[]
    }>(`repos/${repo}/actions/runs?per_page=100`)
    return {
        homepage: info?.homepage || null,
        runs: (runs?.workflow_runs ?? []).map((run) => ({
            path: run.path.replace(/@.*$/, ''),
            at: run.created_at,
        })),
    }
}

export async function namedByApp(
    ctx: Ctx,
    repo: string,
    others: readonly { id: string; path: string }[],
): Promise<string | null> {
    const needle = new RegExp(
        `github:${repo.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\w.-])`,
        'i',
    )
    for (const other of others) {
        const flake = await ctx.readFile(`${other.path}/flake.nix`)
        if (flake && needle.test(flake)) return other.id
    }
    return null
}

export async function collectTierSignals(
    ctx: Ctx,
    root: string,
    origin: Partial<TierOrigin> = {},
): Promise<TierSignals> {
    const now = ctx.now()
    const since = new Date(now.getTime() - 30 * 86_400_000).toISOString()
    const log = await ctx.exec(
        'git',
        ['log', `--since=${since}`, '--format=%H'],
        { cwd: root, timeoutMs: 15_000 },
    )
    const last = await ctx.exec('git', ['log', '-1', '--format=%cI'], {
        cwd: root,
        timeoutMs: 15_000,
    })
    const lastAt = last.code === 0 ? last.stdout.trim() : ''
    const top = [
        ...(await ctx.glob('*', root)),
        ...(await ctx.glob('.github/workflows/*', root)),
    ]
    const names = new Set(top)
    let homepage = origin.homepage ?? null
    let deployRun: TierSignals['deployRun'] = null
    if (origin.repo) {
        const github = await githubSignals(ctx, origin.repo)
        homepage ??= github.homepage
        const cutoff = now.getTime() - DORMANT_DAYS * 86_400_000
        const recent = github.runs
            .filter(
                (run) =>
                    DEPLOY_WORKFLOW.test(run.path)
                    && Date.parse(run.at) >= cutoff,
            )
            .toSorted((a, b) => b.at.localeCompare(a.at))[0]
        if (recent)
            deployRun = {
                workflow: recent.path.replace(/^.*\//, ''),
                at: recent.at,
            }
    }
    const pkg = await ctx.readFile(`${root}/package.json`)
    if (!homepage && pkg) {
        try {
            const value = (JSON.parse(pkg) as { homepage?: unknown }).homepage
            if (typeof value === 'string' && value) homepage = value
        } catch {
            homepage = null
        }
    }
    return {
        lastCommitDays:
            lastAt ?
                Math.floor((now.getTime() - Date.parse(lastAt)) / 86_400_000)
            :   null,
        commitsLast30Days:
            log.code === 0 ? log.stdout.split('\n').filter(Boolean).length : 0,
        deployConfigs: DEPLOY_FILES.filter((file) => names.has(file)),
        dockerfile: top.some((file) =>
            /^(?:Dockerfile|Containerfile)(?:\..+)?$/.test(file),
        ),
        homepage,
        deployRun,
        namedBy: origin.namedBy ?? null,
    }
}

export async function guessRepoTier(
    ctx: Ctx,
    root: string,
    remoteUrl: string | null,
    remote: string | null,
    others: readonly { id: string; path: string }[],
): Promise<TierGuess> {
    const repo = remote && /github\.com/.test(remoteUrl ?? '') ? remote : null
    const namedBy = repo ? await namedByApp(ctx, repo, others) : null
    return guessTier(await collectTierSignals(ctx, root, { repo, namedBy }))
}
