import { afterEach, expect, test } from 'bun:test'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { collectTierSignals, guessTier } from '../src/core/tier.ts'
import { realCtx } from '../src/core/ctx.ts'
import { dirty } from '../src/detectors/hygiene/dirty.ts'
import { largeFile } from '../src/detectors/hygiene/large-file.ts'
import { noGitignore } from '../src/detectors/hygiene/no-gitignore.ts'
import { noLicense } from '../src/detectors/hygiene/no-license.ts'
import { noRemote } from '../src/detectors/hygiene/no-remote.ts'
import { stale } from '../src/detectors/hygiene/stale.ts'
import { unpushed } from '../src/detectors/hygiene/unpushed.ts'
import { appOf, ghCtx, githubRepoFixture } from './gh-kit.ts'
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

test('no-remote fires only without an origin', async () => {
    const lone = repo()
    const [f] = await noRemote.run(
        appOf(lone, { remote: null }),
        ghCtx(inDays(0)),
    )
    expect(f).toMatchObject({
        kind: 'no-remote',
        severity: 'medium',
        fix: 'none',
    })
    const pushed = repo({ remote: true })
    expect(await noRemote.run(appOf(pushed), ghCtx(inDays(0)))).toEqual([])
})

test('unpushed waits more than 3 days before reporting commits missing from origin', async () => {
    const r = repo({ remote: true })
    r.commit('feat: local one')
    r.commit('feat: local two')
    const app = appOf(r)
    expect(await unpushed.run(app, ghCtx(inDays(2)))).toEqual([])
    expect(await unpushed.run(app, ghCtx(inDays(3.5)))).toHaveLength(1)
    const [f] = await unpushed.run(app, ghCtx(inDays(4)))
    expect(f).toMatchObject({
        kind: 'unpushed',
        subject: 'main',
        severity: 'low',
        fix: 'none',
    })
    expect(f?.evidence).toMatchObject({ count: 2 })
    r.git('push', '-q')
    expect(await unpushed.run(app, ghCtx(inDays(10)))).toEqual([])
})

test('dirty reports uncommitted work whose files are older than 7 days by mtime', async () => {
    const r = repo()
    r.write('wip.txt', 'x')
    const app = appOf(r, { remote: null })
    expect(await dirty.run(app, ghCtx(inDays(6)))).toEqual([])
    const [f] = await dirty.run(app, ghCtx(inDays(8)))
    expect(f).toMatchObject({ kind: 'dirty', severity: 'info', fix: 'none' })
    expect(f?.evidence).toMatchObject({ count: 1, oldestFile: 'wip.txt' })
    r.git('add', '-A')
    r.git('commit', '-q', '-m', 'wip')
    expect(await dirty.run(app, ghCtx(inDays(30)))).toEqual([])
})

test('no-license applies to public GitHub repos without a license file', async () => {
    const r = repo()
    githubRepoFixture(r)
    const app = appOf(r)
    expect(
        await noLicense.run(app, ghCtx(inDays(0), { info: { private: true } })),
    ).toEqual([])
    const [f] = await noLicense.run(
        app,
        ghCtx(inDays(0), { info: { private: false } }),
    )
    expect(f).toMatchObject({
        kind: 'no-license',
        severity: 'info',
        fix: 'none',
    })
    r.commit('docs: license', { LICENSE: 'MIT' })
    expect(
        await noLicense.run(
            app,
            ghCtx(inDays(0), { info: { private: false } }),
        ),
    ).toEqual([])
})

test('no-gitignore proposes a stack template and the recipe resolves it', async () => {
    const r = repo({ files: { 'package.json': '{}', 'bun.lock': '' } })
    const app = appOf(r, { remote: null, stacks: ['bun'] })
    const [f] = await noGitignore.run(app, ghCtx(inDays(0)))
    expect(f).toMatchObject({
        kind: 'no-gitignore',
        fix: 'deterministic',
        evidence: { template: 'bun' },
    })
    expect(f?.recipe?.allowedPaths).toEqual(['.gitignore'])
    for (const [cmd, ...args] of f?.recipe?.commands ?? [])
        expect(
            Bun.spawnSync([cmd as string, ...args], { cwd: r.path }).exitCode,
        ).toBe(0)
    expect(readFileSync(join(r.path, '.gitignore'), 'utf8')).toContain(
        'node_modules/',
    )
    expect(await noGitignore.run(app, ghCtx(inDays(0)))).toEqual([])
})

test('large-file reports tracked files over 10 MiB, one finding per file', async () => {
    const r = repo()
    writeFileSync(join(r.path, 'big.bin'), Buffer.alloc(10 * 1024 * 1024 + 1))
    writeFileSync(join(r.path, 'edge.bin'), Buffer.alloc(10 * 1024 * 1024))
    r.git('add', '-A')
    r.git('commit', '-q', '-m', 'add blobs')
    const found = await largeFile.run(
        appOf(r, { remote: null }),
        ghCtx(inDays(0)),
    )
    expect(found.map((f) => f.subject)).toEqual(['big.bin'])
    expect(found[0]).toMatchObject({
        severity: 'low',
        fix: 'none',
        evidence: { bytes: 10 * 1024 * 1024 + 1 },
    })
})

test('stale suggests archiving a prod or side app quiet for 90 days', async () => {
    const r = repo()
    const app = appOf(r, { remote: null })
    expect(await stale.run(app, ghCtx(inDays(89)))).toEqual([])
    const [f] = await stale.run(app, ghCtx(inDays(91)))
    expect(f).toMatchObject({
        kind: 'stale',
        fix: 'none',
        evidence: { suggestedTier: 'archived' },
    })
    expect(stale.applies(appOf(r, { tier: 'archived' }))).toBe(false)
    expect(stale.applies(appOf(r, { tier: 'prod' }))).toBe(true)
})

test('guessTier turns signals into a tier with reasons', () => {
    const base = {
        commitsLast30Days: 0,
        deployConfigs: [],
        dockerfile: false,
        releaseWorkflow: false,
        homepage: null,
    }
    expect(guessTier({ ...base, deployConfigs: ['railway.json'] })).toEqual({
        tier: 'prod',
        reasons: ['deploy config railway.json'],
    })
    expect(
        guessTier({
            ...base,
            dockerfile: true,
            releaseWorkflow: true,
            homepage: 'https://x.dev',
        }).reasons,
    ).toEqual([
        'has a Dockerfile',
        'has a release workflow',
        'homepage https://x.dev',
    ])
    expect(guessTier({ ...base, commitsLast30Days: 4 })).toEqual({
        tier: 'side',
        reasons: ['4 commits in the last 30 days', 'no deploy signal'],
    })
    expect(guessTier(base).tier).toBe('side')
    expect(guessTier(base).reasons).toContain(
        'no commit in 30 days: maybe archived',
    )
})

test('collectTierSignals reads deploy files, workflows and recent commits', async () => {
    const r = repo({
        files: {
            'railway.json': '{}',
            Dockerfile: 'FROM x',
            '.github/workflows/release.yml': '',
            'package.json': '{"homepage":"https://x.dev"}',
        },
    })
    const signals = await collectTierSignals(realCtx({ quiet: true }), r.path)
    expect(signals).toEqual({
        commitsLast30Days: 1,
        deployConfigs: ['railway.json'],
        dockerfile: true,
        releaseWorkflow: true,
        homepage: 'https://x.dev',
    })
})

test('add sets the default tier from the guess, keeps the reasons, and apps shows them', async () => {
    const home = makeHome()
    try {
        const prod = repo({ files: { 'railway.json': '{}' } })
        const side = repo()
        expect(cli(home, ['add', prod.path, side.path]).code).toBe(0)
        const apps = JSON.parse(cli(home, ['apps', '--json']).stdout).apps as {
            path: string
            tier: string
            tierReasons: string[]
        }[]
        expect(
            apps.find((a) =>
                a.path.endsWith(prod.path.split('/').slice(-2).join('/')),
            ),
        ).toMatchObject({
            tier: 'prod',
            tierReasons: ['deploy config railway.json'],
        })
        expect(apps.filter((a) => a.tier === 'side')).toHaveLength(1)
        expect(cli(home, ['apps']).stdout).toContain(
            'deploy config railway.json',
        )
    } finally {
        home.cleanup()
    }
})

test('an explicit tier in .maintain.toml wins over the guess', async () => {
    const home = makeHome()
    try {
        const r = repo({
            files: {
                'railway.json': '{}',
                '.maintain.toml': 'tier = "side"\n',
            },
        })
        cli(home, ['add', r.path])
        const [app] = JSON.parse(cli(home, ['apps', '--json']).stdout).apps as {
            tier: string
            tierReasons: string[]
        }[]
        expect(app).toMatchObject({
            tier: 'side',
            tierReasons: ['set in .maintain.toml'],
        })
    } finally {
        home.cleanup()
    }
})

test('maintain scan --watcher hygiene and --watcher ci work on temp repos', async () => {
    const home = makeHome()
    try {
        const r = repo({
            files: {
                'src/a.test.ts': '',
                'package.json': '{"scripts":{"test":"bun test"}}',
            },
        })
        cli(home, ['add', r.path])
        const hygiene = cli(home, ['scan', '--watcher', 'hygiene', '--json'])
        expect(hygiene.code).toBe(0)
        const kinds = (
            JSON.parse(hygiene.stdout).runs as {
                detector: string
                found: number
            }[]
        )
            .filter((run) => run.found > 0)
            .map((run) => run.detector)
            .toSorted()
        expect(kinds).toEqual([
            'hygiene/no-gitignore',
            'hygiene/no-readme',
            'hygiene/no-remote',
        ])
        const ci = cli(home, ['scan', '--watcher', 'ci', '--json'])
        expect(ci.code).toBe(0)
        const runs = JSON.parse(ci.stdout).runs as {
            detector: string
            found: number
        }[]
        expect(runs.map((run) => run.detector).toSorted()).toEqual([
            'ci/missing',
            'ci/not-running',
        ])
        expect(runs.find((run) => run.detector === 'ci/missing')?.found).toBe(1)
        const listed = cli(home, [
            'findings',
            '--watcher',
            'ci',
            '--json',
        ]).stdout
        expect(listed).toContain('Tests exist but no CI workflow runs them')
    } finally {
        home.cleanup()
    }
})
