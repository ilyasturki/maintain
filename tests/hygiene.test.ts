import { afterEach, expect, test } from 'bun:test'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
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

test('no-remote also says the workflows can never run, so ci/not-running stays quiet', async () => {
    const lone = repo({ files: { '.github/workflows/ci.yml': 'on: push\n' } })
    const [f] = await noRemote.run(
        appOf(lone, { remote: null }),
        ghCtx(inDays(0)),
    )
    expect(f?.detail).toContain('1 workflow can never run')
    expect(f?.evidence).toMatchObject({
        workflows: ['.github/workflows/ci.yml'],
    })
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

test('dirty reports uncommitted work only after two scans an hour apart, and only for files older than 7 days', async () => {
    const r = repo()
    r.write('wip.txt', 'x')
    const app = appOf(r, { remote: null })
    const cache = new Map<string, { text: string; at: Date }>()
    const at = (when: string) => ({
        ...ghCtx(when),
        cache: {
            read: async (key: string) => cache.get(key) ?? null,
            write: async (key: string, text: string) => {
                cache.set(key, { text, at: new Date(when) })
            },
        },
    })
    expect(await dirty.run(app, at(inDays(8)))).toEqual([])
    expect(
        await dirty.run(
            app,
            at(new Date(Date.parse(inDays(8)) + 1_800_000).toISOString()),
        ),
    ).toEqual([])
    const [f] = await dirty.run(
        app,
        at(new Date(Date.parse(inDays(8)) + 3_700_000).toISOString()),
    )
    expect(f).toMatchObject({ kind: 'dirty', severity: 'info', fix: 'none' })
    expect(f?.evidence).toMatchObject({ count: 1, oldestFile: 'wip.txt' })
    r.git('add', '-A')
    r.git('commit', '-q', '-m', 'wip')
    expect(await dirty.run(app, at(inDays(30)))).toEqual([])
    r.write('later.txt', 'y')
    expect(await dirty.run(app, at(inDays(40)))).toEqual([])
})

test('dirty stays quiet while the files are younger than 7 days, even when confirmed', async () => {
    const r = repo()
    r.write('wip.txt', 'x')
    const app = appOf(r, { remote: null })
    const cache = new Map<string, { text: string; at: Date }>()
    const at = (when: string) => ({
        ...ghCtx(when),
        cache: {
            read: async (key: string) => cache.get(key) ?? null,
            write: async (key: string, text: string) => {
                cache.set(key, { text, at: new Date(when) })
            },
        },
    })
    await dirty.run(app, at(inDays(2)))
    expect(await dirty.run(app, at(inDays(3)))).toEqual([])
})

test('no-license reports GitHub repos without a license file, private ones at info and public ones at low', async () => {
    const r = repo()
    githubRepoFixture(r)
    const app = appOf(r)
    const [quiet] = await noLicense.run(
        app,
        ghCtx(inDays(0), { info: { private: true } }),
    )
    expect(quiet).toMatchObject({
        severity: 'info',
        title: 'Private repository without a LICENSE file',
    })
    const [f] = await noLicense.run(
        app,
        ghCtx(inDays(0), { info: { private: false } }),
    )
    expect(f).toMatchObject({
        kind: 'no-license',
        severity: 'low',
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
    for (const { path, content } of f?.recipe?.writes ?? [])
        writeFileSync(join(r.path, path), content)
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
