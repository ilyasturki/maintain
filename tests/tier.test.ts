import { spawnSync } from 'node:child_process'
import { afterEach, expect, test } from 'bun:test'
import { fakeCtx } from '../src/core/ctx.ts'
import {
    collectTierSignals,
    guessRepoTier,
    guessTier,
    homepageAnswers,
    namedByApp,
    namedByDeployment,
    serverDefinition,
    type TierSignals,
} from '../src/core/tier.ts'
import { apiRun, ghCtx } from './gh-kit.ts'
import { GIT_ENV, type Repo, cli, makeHome, makeRepo } from './kit.ts'

const repos: Repo[] = []
function repo(spec: Parameters<typeof makeRepo>[0] = {}): Repo {
    const r = makeRepo(spec)
    repos.push(r)
    return r
}
afterEach(() => {
    for (const r of repos.splice(0)) r.cleanup()
})

const inDays = (n: number): string =>
    new Date(Date.now() + n * 86_400_000 + 60_000).toISOString()

const run = (id: number, path: string, createdAt: string) =>
    apiRun({ id, path, createdAt })

const quiet: TierSignals = {
    lastCommitDays: 3,
    commitsLast30Days: 4,
    deployConfigs: [],
    dockerfile: false,
    homepage: null,
    homepageAnswer: null,
    deployRun: null,
    namedBy: null,
    namedVia: null,
    server: null,
}

test('prod needs a sign of deployment, each one named in the reasons, strongest first', () => {
    expect(guessTier({ ...quiet, deployConfigs: ['railway.json'] })).toEqual({
        tier: 'prod',
        reasons: ['deploy config railway.json'],
    })
    expect(
        guessTier({
            ...quiet,
            dockerfile: true,
            homepage: 'https://x.dev',
            homepageAnswer: { url: 'https://x.dev', status: 200 },
            deployRun: { workflow: 'release.yml', at: '2026-02-01T10:00:00Z' },
            namedBy: 'nixos',
            namedVia: 'a flake input',
        }).reasons,
    ).toEqual([
        'its homepage https://x.dev answers (200)',
        'nixos names it as a flake input',
        'release.yml ran on 2026-02-01',
    ])
})

test('a Dockerfile alone is not production, and a homepage that stays silent is said', () => {
    expect(
        guessTier({
            ...quiet,
            dockerfile: true,
            homepage: 'https://x.dev',
        }),
    ).toEqual({
        tier: 'side',
        reasons: [
            '4 commits in the last 30 days',
            'no sign of a deployment',
            'its homepage https://x.dev does not answer',
            'a Dockerfile alone does not mean it is deployed',
        ],
    })
})

test('without a sign of deployment an active repo is side and says why', () => {
    expect(guessTier(quiet)).toEqual({
        tier: 'side',
        reasons: ['4 commits in the last 30 days', 'no sign of a deployment'],
    })
    expect(
        guessTier({ ...quiet, commitsLast30Days: 0, lastCommitDays: 40 })
            .reasons[0],
    ).toBe('last commit 40 days ago')
})

test('no commit for 90 days is archived, unless a deploy workflow ran meanwhile', () => {
    const dormant = { ...quiet, commitsLast30Days: 0, lastCommitDays: 120 }
    expect(guessTier({ ...dormant, dockerfile: true })).toEqual({
        tier: 'archived',
        reasons: ['no commit for 120 days'],
    })
    expect(guessTier({ ...dormant, lastCommitDays: 89 }).tier).toBe('side')
    expect(guessTier({ ...dormant, lastCommitDays: null }).reasons).toEqual([
        'no commit yet',
    ])
    expect(
        guessTier({
            ...dormant,
            deployRun: { workflow: 'deploy.yml', at: '2026-02-01T00:00:00Z' },
        }).tier,
    ).toBe('prod')
})

test('only a release or deploy workflow run of the last 90 days counts', async () => {
    const r = repo()
    const world = {
        runs: [
            run(1, '.github/workflows/ci.yml', inDays(-1)),
            run(2, '.github/workflows/release.yml', inDays(-120)),
        ],
    }
    const none = await collectTierSignals(ghCtx(inDays(0), world), r.path, {
        repo: 'o/r',
    })
    expect(none.deployRun).toBeNull()
    world.runs.push(run(3, '.github/workflows/deploy-prod.yml', inDays(-10)))
    const found = await collectTierSignals(ghCtx(inDays(0), world), r.path, {
        repo: 'o/r',
    })
    expect(found.deployRun).toMatchObject({ workflow: 'deploy-prod.yml' })
    expect(found.lastCommitDays).toBe(0)
})

function withFetch(
    ctx: ReturnType<typeof ghCtx>,
    answers: Record<string, number>,
    seen: { url: string; method?: string }[] = [],
) {
    return {
        ...ctx,
        async fetch(input: string | URL, init?: RequestInit) {
            seen.push({ url: String(input), method: init?.method })
            const status = answers[String(input)]
            if (status === undefined) throw new Error('no route')
            return new Response('', { status })
        },
    }
}

test('a workflow file that never ran is no evidence, and the homepage comes from the remote', async () => {
    const r = repo({ files: { '.github/workflows/release.yml': '' } })
    const signals = await collectTierSignals(
        withFetch(ghCtx(inDays(0), { info: { homepage: 'https://x.dev' } }), {
            'https://x.dev': 200,
        }),
        r.path,
        { repo: 'o/r' },
    )
    expect(signals).toMatchObject({
        deployRun: null,
        homepage: 'https://x.dev',
        homepageAnswer: { url: 'https://x.dev', status: 200 },
    })
})

test('a homepage without a scheme gets one, is asked once with HEAD and the answer is kept for 7 days', async () => {
    const seen: { url: string; method?: string }[] = []
    const ctx = fakeCtx({ now: '2026-03-01T00:00:00Z' })
    const probe = {
        ...ctx,
        async fetch(input: string | URL, init?: RequestInit) {
            seen.push({ url: String(input), method: init?.method })
            return new Response('', { status: 200 })
        },
    }
    expect(await homepageAnswers(probe, 'shop.example.com')).toEqual({
        url: 'https://shop.example.com',
        status: 200,
    })
    await homepageAnswers(probe, 'https://shop.example.com/')
    expect(seen).toEqual([{ url: 'https://shop.example.com', method: 'HEAD' }])
    ctx.advance(8 * 86_400_000)
    await homepageAnswers(probe, 'shop.example.com')
    expect(seen).toHaveLength(2)
})

test('a homepage that errors or says 404 or 500 is not an answer', async () => {
    const ctx = fakeCtx({ now: '2026-03-01T00:00:00Z' })
    const status = (code: number) => ({
        ...ctx,
        async fetch() {
            return new Response('', { status: code })
        },
    })
    expect(await homepageAnswers(status(404), 'a.example.com')).toBeNull()
    expect(await homepageAnswers(status(503), 'b.example.com')).toBeNull()
    expect(await homepageAnswers(status(403), 'c.example.com')).toMatchObject({
        status: 403,
    })
    expect(
        await homepageAnswers(
            {
                ...ctx,
                async fetch() {
                    throw new Error('dns')
                },
            },
            'd.example.com',
        ),
    ).toBeNull()
})

test('a repo named in another registered repo compose or Caddy file is deployed', async () => {
    const ctx = fakeCtx({
        files: {
            '/infra/flake.nix': 'inputs.x.url = "github:me/other";',
            '/infra/compose.yml':
                'services:\n  web:\n    image: ghcr.io/me/shop:latest\n',
            '/edge/Caddyfile':
                'shop.example.com {\n  reverse_proxy web:3000\n}\n',
        },
    })
    const others = [
        { id: 'infra', path: '/infra' },
        { id: 'edge', path: '/edge' },
    ]
    expect(await namedByDeployment(ctx, 'me/shop', null, others)).toEqual({
        app: 'infra',
        via: 'a service in compose.yml',
    })
    expect(
        await namedByDeployment(ctx, 'me/blog', 'shop.example.com', others),
    ).toEqual({ app: 'edge', via: 'a site in Caddyfile' })
    expect(
        await namedByDeployment(ctx, 'me/blog', 'blog.example.com', others),
    ).toBeNull()
    expect(await namedByDeployment(ctx, 'me/sho', null, others)).toBeNull()
})

test('a repo is prod when another registered repo names it as a nix input', async () => {
    const ctx = fakeCtx({
        files: {
            '/nixos/flake.nix': 'inputs.t.url = "github:me/other-app";',
            '/dots/flake.nix':
                'inputs.a.url = "github:me/app/main"; inputs.b.url = "github:me/app-two";',
        },
    })
    const others = [
        { id: 'nixos', path: '/nixos' },
        { id: 'dots', path: '/dots' },
    ]
    expect(await namedByApp(ctx, 'me/app', others)).toBe('dots')
    expect(await namedByApp(ctx, 'me/app-t', others)).toBeNull()
    expect(await namedByApp(ctx, 'me/zzz', others)).toBeNull()
})

test('guessRepoTier reads GitHub only for github.com remotes', async () => {
    const r = repo()
    const ctx = withFetch(
        ghCtx(inDays(0), { info: { homepage: 'https://x.dev' } }),
        { 'https://x.dev': 200 },
    )
    const github = await guessRepoTier(
        ctx,
        r.path,
        'git@github.com:o/r.git',
        'o/r',
        [],
    )
    expect(github).toMatchObject({ tier: 'prod' })
    const elsewhere = await guessRepoTier(
        ctx,
        r.path,
        'git@gitlab.com:o/r.git',
        'o/r',
        [],
    )
    expect(elsewhere.tier).toBe('side')
})

test('discover shows why each repo got its tier', () => {
    const home = makeHome()
    try {
        const parent = repo({ files: { 'railway.json': '{}' } })
            .path.split('/')
            .slice(0, -1)
            .join('/')
        const out = cli(home, ['discover', parent, '--depth', '1']).stdout
        expect(out).toContain('Why each tier')
        expect(out).toContain('deploy config railway.json')
    } finally {
        home.cleanup()
    }
})

test('discover never proposes a TEST repo, and lists archived ones as skipped with the way to add them', () => {
    const home = makeHome()
    try {
        const first = repo({ name: 'shop', files: { 'railway.json': '{}' } })
        const parent = first.path.split('/').slice(0, -1).join('/')
        const demo = makeRepo({ name: 'TEST-demo', parent })
        const old = makeRepo({ name: 'old-site', parent })
        spawnSync(
            'git',
            ['commit', '--amend', '--no-edit', '--allow-empty', '-q'],
            {
                cwd: old.path,
                env: {
                    ...process.env,
                    ...GIT_ENV,
                    GIT_COMMITTER_DATE: '2020-01-01T00:00:00Z',
                },
            },
        )
        repos.push(demo, old)
        const out = cli(home, ['discover', parent, '--depth', '1']).stdout
        expect(out).toContain('shop')
        expect(out).not.toContain('TEST-demo ')
        expect(out).toContain('skipped 1 (test repository)')
        expect(out).toContain('skipped: archived (1)')
        expect(out).toContain('maintain add <path>')
        expect(out).toContain(`old-site: no commit for`)
        expect(out).toContain(old.path)
    } finally {
        home.cleanup()
    }
})

test('status shows the whole reason of a tier, never cut in the middle', () => {
    const home = makeHome()
    try {
        const r = repo({
            files: { 'railway.json': '{}', Procfile: '', 'fly.toml': '' },
        })
        cli(home, ['add', r.path])
        const out = cli(home, ['apps']).stdout.replaceAll(/\s+/g, ' ')
        expect(out).toContain('deploy config railway.json, fly.toml, Procfile')
        expect(out).not.toContain('…')
    } finally {
        home.cleanup()
    }
})

test('a homepage on a code host is not evidence of a deployment', async () => {
    const ctx = fakeCtx()
    expect(
        await homepageAnswers(ctx, 'https://github.com/acme/shop#readme'),
    ).toBe(null)
    expect(
        await homepageAnswers(ctx, 'https://www.npmjs.com/package/shop'),
    ).toBe(null)
    expect(ctx.calls.filter((call) => call.kind === 'fetch')).toEqual([])
})

test('a flake that defines a server with Caddy sites is production', async () => {
    const ctx = fakeCtx({
        files: {
            '/r/flake.nix': 'outputs = { nixosConfigurations.apps = x; }',
            '/r/apps/shop.nix':
                'services.caddy.virtualHosts."shop.example.com" = {};',
        },
    })
    expect(await serverDefinition(ctx, '/r')).toBe(
        'nixosConfigurations.apps, a Caddy site in apps/shop.nix',
    )
    expect(
        await serverDefinition(
            fakeCtx({ files: { '/r/flake.nix': 'outputs = {}' } }),
            '/r',
        ),
    ).toBe(null)
})

test('discover counts the repos found beside it when looking for who names a repo', () => {
    const home = makeHome()
    try {
        const site = repo({ name: 'site' })
        const parent = site.path.split('/').slice(0, -1).join('/')
        const infra = makeRepo({
            name: 'infra',
            parent,
            files: {
                'flake.nix': 'inputs.site.url = "github:acme/site";\n',
            },
        })
        repos.push(infra)
        spawnSync(
            'git',
            ['remote', 'add', 'origin', 'https://github.com/acme/site.git'],
            {
                cwd: site.path,
            },
        )
        const out = cli(home, ['discover', parent, '--depth', '1']).stdout
        expect(out.replaceAll(/\s+/g, ' ')).toContain(
            'site (prod): infra names it as a flake input',
        )
    } finally {
        home.cleanup()
    }
})
