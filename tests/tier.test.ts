import { afterEach, expect, test } from 'bun:test'
import { fakeCtx } from '../src/core/ctx.ts'
import {
    collectTierSignals,
    guessRepoTier,
    guessTier,
    namedByApp,
    type TierSignals,
} from '../src/core/tier.ts'
import { apiRun, ghCtx } from './gh-kit.ts'
import { type Repo, cli, makeHome, makeRepo } from './kit.ts'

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
    deployRun: null,
    namedBy: null,
}

test('prod needs a sign of deployment, each one named in the reasons', () => {
    expect(guessTier({ ...quiet, deployConfigs: ['railway.json'] })).toEqual({
        tier: 'prod',
        reasons: ['deploy config railway.json'],
    })
    expect(
        guessTier({
            ...quiet,
            dockerfile: true,
            homepage: 'https://x.dev',
            deployRun: { workflow: 'release.yml', at: '2026-02-01T10:00:00Z' },
            namedBy: 'nixos',
        }).reasons,
    ).toEqual([
        'has a Dockerfile',
        'release.yml ran on 2026-02-01',
        'homepage https://x.dev',
        'nixos uses it as a nix input',
    ])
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

test('a workflow file that never ran is no evidence, and the homepage comes from the remote', async () => {
    const r = repo({ files: { '.github/workflows/release.yml': '' } })
    const signals = await collectTierSignals(
        ghCtx(inDays(0), { info: { homepage: 'https://x.dev' } }),
        r.path,
        { repo: 'o/r' },
    )
    expect(signals).toMatchObject({
        deployRun: null,
        homepage: 'https://x.dev',
    })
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
    const ctx = ghCtx(inDays(0), { info: { homepage: 'https://x.dev' } })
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
        expect(out).toContain('WHY')
        expect(out).toContain('deploy config railway.json')
    } finally {
        home.cleanup()
    }
})
