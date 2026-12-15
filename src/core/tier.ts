import type { Ctx } from './ctx.ts'
import type { Tier } from './types.ts'

const DORMANT_DAYS = 90

export type TierSignals = {
    lastCommitDays: number | null
    commitsLast30Days: number
    deployConfigs: string[]
    dockerfile: boolean
    homepage: string | null
    homepageAnswer: { url: string; status: number } | null
    deployRun: { workflow: string; at: string } | null
    namedBy: string | null
    namedVia: string | null
    server: string | null
}

export type TierGuess = { tier: Tier; reasons: string[] }

export function guessTier(signals: TierSignals): TierGuess {
    const reasons: string[] = []
    if (signals.homepageAnswer)
        reasons.push(
            `its homepage ${signals.homepageAnswer.url} answers (${signals.homepageAnswer.status})`,
        )
    if (signals.namedBy)
        reasons.push(
            `${signals.namedBy} names it as ${signals.namedVia ?? 'a deployed service'}`,
        )
    if (signals.deployRun)
        reasons.push(
            `${signals.deployRun.workflow} ran on ${signals.deployRun.at.slice(0, 10)}`,
        )
    if (signals.server)
        reasons.push(
            `it defines a server that hosts public sites (${signals.server})`,
        )
    if (signals.deployConfigs.length > 0)
        reasons.push(`deploy config ${signals.deployConfigs.join(', ')}`)
    if (reasons.length > 0) return { tier: 'prod', reasons }
    const dormant =
        signals.lastCommitDays === null
        || signals.lastCommitDays >= DORMANT_DAYS
    if (dormant)
        return {
            tier: 'archived',
            reasons: [
                signals.lastCommitDays === null ?
                    'no commit yet'
                :   `no commit for ${signals.lastCommitDays} ${signals.lastCommitDays === 1 ? 'day' : 'days'}`,
            ],
        }
    const why = [
        signals.commitsLast30Days > 0 ?
            `${signals.commitsLast30Days} ${signals.commitsLast30Days === 1 ? 'commit' : 'commits'} in the last 30 days`
        :   `last commit ${signals.lastCommitDays} ${signals.lastCommitDays === 1 ? 'day' : 'days'} ago`,
        'no sign of a deployment',
    ]
    if (signals.homepage && !signals.homepageAnswer)
        why.push(`its homepage ${signals.homepage} does not answer`)
    if (signals.dockerfile)
        why.push('a Dockerfile alone does not mean it is deployed')
    return { tier: 'side', reasons: why }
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
    namedVia: string | null
    others: readonly { id: string; path: string }[]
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

const HOMEPAGE_TTL_MS = 7 * 86_400_000

const CODE_HOSTS =
    /(?:^|\.)(?:github\.com|gitlab\.com|bitbucket\.org|codeberg\.org|npmjs\.com|pypi\.org|crates\.io|pkg\.go\.dev|github\.io)$/i

export function normalizeHomepage(raw: string): string | null {
    const text = raw.trim()
    if (!text) return null
    try {
        const url = new URL(
            /^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `https://${text}`,
        )
        if (CODE_HOSTS.test(url.hostname)) return null
        return url.protocol === 'https:' || url.protocol === 'http:' ?
                url.href.replace(/\/$/, '')
            :   null
    } catch {
        return null
    }
}

export async function homepageAnswers(
    ctx: Ctx,
    raw: string,
): Promise<{ url: string; status: number } | null> {
    const url = normalizeHomepage(raw)
    if (!url) return null
    const key = `tier-homepage-${url}`
    const cached = await ctx.cache.read(key)
    let status: number | null | undefined
    if (cached && ctx.now().getTime() - cached.at.getTime() < HOMEPAGE_TTL_MS)
        try {
            status = (JSON.parse(cached.text) as { status: number | null })
                .status
        } catch {
            status = undefined
        }
    if (status === undefined) {
        try {
            const response = await ctx.fetch(url, {
                method: 'HEAD',
                redirect: 'follow',
                signal: AbortSignal.timeout(8_000),
            })
            status = response.status
        } catch {
            status = null
        }
        await ctx.cache.write(key, JSON.stringify({ status }))
    }
    const answers =
        status !== null
        && (status < 400 || status === 401 || status === 403 || status === 405)
    return answers ? { url, status: status as number } : null
}

const escapePattern = (text: string): string =>
    text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

export async function namedByDeployment(
    ctx: Ctx,
    repo: string | null,
    host: string | null,
    others: readonly { id: string; path: string }[],
): Promise<{ app: string; via: string } | null> {
    const slug =
        repo ?
            new RegExp(`(?<![\\w.-])${escapePattern(repo)}(?![\\w.-])`, 'i')
        :   null
    for (const other of others) {
        if (slug) {
            const flake = await ctx.readFile(`${other.path}/flake.nix`)
            if (flake && slug.test(flake))
                return { app: other.id, via: 'a flake input' }
            const composes = [
                ...(await ctx.glob('*compose*.{yml,yaml}', other.path)),
                ...(await ctx.glob('*/*compose*.{yml,yaml}', other.path)),
            ]
            for (const file of composes) {
                const text = await ctx.readFile(`${other.path}/${file}`)
                if (text && slug.test(text))
                    return { app: other.id, via: `a service in ${file}` }
            }
        }
        if (host) {
            const hostPattern = new RegExp(
                `(?<![\\w.-])${escapePattern(host)}(?![\\w.-])`,
                'i',
            )
            const caddies = [
                ...(await ctx.glob('Caddyfile*', other.path)),
                ...(await ctx.glob('*.caddy', other.path)),
                ...(await ctx.glob('*/Caddyfile*', other.path)),
            ]
            for (const file of caddies) {
                const text = await ctx.readFile(`${other.path}/${file}`)
                if (text && hostPattern.test(text))
                    return { app: other.id, via: `a site in ${file}` }
            }
        }
    }
    return null
}

export async function serverDefinition(
    ctx: Ctx,
    root: string,
): Promise<string | null> {
    const flake = await ctx.readFile(`${root}/flake.nix`)
    const host = flake?.match(/nixosConfigurations\.([\w-]+)\s*=/)?.[1]
    if (!host) return null
    const files = [
        ...(await ctx.glob('*.nix', root)),
        ...(await ctx.glob('*/*.nix', root)),
    ].slice(0, 200)
    for (const file of files) {
        const text = await ctx.readFile(`${root}/${file}`)
        if (text && /virtualHosts/.test(text))
            return `nixosConfigurations.${host}, a Caddy site in ${file}`
    }
    return null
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
    const homepageAnswer =
        homepage ? await homepageAnswers(ctx, homepage) : null
    let namedBy = origin.namedBy ?? null
    let namedVia = origin.namedVia ?? null
    if (!namedBy && origin.others && origin.others.length > 0) {
        const host =
            homepage ?
                new URL(normalizeHomepage(homepage) ?? 'http://-').hostname
            :   null
        const named = await namedByDeployment(
            ctx,
            origin.repo ?? null,
            host && host !== '-' ? host : null,
            origin.others,
        )
        namedBy = named?.app ?? null
        namedVia = named?.via ?? null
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
        homepageAnswer,
        deployRun,
        namedBy,
        namedVia,
        server: await serverDefinition(ctx, root),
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
    return guessTier(await collectTierSignals(ctx, root, { repo, others }))
}
