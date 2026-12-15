import type { Ctx } from './ctx.ts'
import type { Tier } from './types.ts'

export type TierSignals = {
    commitsLast30Days: number
    deployConfigs: string[]
    dockerfile: boolean
    releaseWorkflow: boolean
    homepage: string | null
}

export type TierGuess = { tier: Tier; reasons: string[] }

export function guessTier(signals: TierSignals): TierGuess {
    const reasons: string[] = []
    if (signals.deployConfigs.length > 0)
        reasons.push(`deploy config ${signals.deployConfigs.join(', ')}`)
    if (signals.dockerfile) reasons.push('has a Dockerfile')
    if (signals.releaseWorkflow) reasons.push('has a release workflow')
    if (signals.homepage) reasons.push(`homepage ${signals.homepage}`)
    if (reasons.length > 0) return { tier: 'prod', reasons }
    if (signals.commitsLast30Days > 0)
        return {
            tier: 'side',
            reasons: [
                `${signals.commitsLast30Days} commits in the last 30 days`,
                'no deploy signal',
            ],
        }
    return {
        tier: 'side',
        reasons: ['no deploy signal', 'no commit in 30 days: maybe archived'],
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

export async function collectTierSignals(
    ctx: Ctx,
    root: string,
    remoteHomepage: string | null = null,
): Promise<TierSignals> {
    const since = new Date(ctx.now().getTime() - 30 * 86_400_000).toISOString()
    const log = await ctx.exec(
        'git',
        ['log', `--since=${since}`, '--format=%H'],
        {
            cwd: root,
            timeoutMs: 15_000,
        },
    )
    const top = [
        ...(await ctx.glob('*', root)),
        ...(await ctx.glob('.github/workflows/*', root)),
    ]
    const names = new Set(top)
    let homepage = remoteHomepage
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
        commitsLast30Days:
            log.code === 0 ? log.stdout.split('\n').filter(Boolean).length : 0,
        deployConfigs: DEPLOY_FILES.filter((file) => names.has(file)),
        dockerfile: top.some((file) =>
            /^(?:Dockerfile|Containerfile)(?:\..+)?$/.test(file),
        ),
        releaseWorkflow: top.some((file) =>
            /^\.github\/workflows\/[^/]*(?:release|deploy)[^/]*\.ya?ml$/i.test(
                file,
            ),
        ),
        homepage,
    }
}
