import { afterEach, expect, test } from 'bun:test'
import { releaseBranchDrift } from '../src/detectors/release/branch-drift.ts'
import { RELEASE_DETECTORS } from '../src/detectors/release/index.ts'
import { releaseTagBehind } from '../src/detectors/release/tag-behind.ts'
import { releaseUnpublished } from '../src/detectors/release/unpublished.ts'
import { releaseVersionMismatch } from '../src/detectors/release/version-mismatch.ts'
import {
    compareVersions,
    parseVersion,
} from '../src/detectors/release/semver.ts'
import { kindPaths } from '../src/fix/paths.ts'
import { apiRun, appOf, ghCtx, githubRepoFixture } from './gh-kit.ts'
import { type Repo, makeRepo } from './kit.ts'

const repos: Repo[] = []
function repo(spec: Parameters<typeof makeRepo>[0] = {}): Repo {
    const r = makeRepo(spec)
    repos.push(r)
    return r
}
afterEach(() => {
    for (const r of repos.splice(0)) r.cleanup()
    delete process.env.GIT_COMMITTER_DATE
    delete process.env.GIT_AUTHOR_DATE
})

const NOW = '2026-03-10T12:00:00.000Z'
const daysAgo = (n: number): string =>
    new Date(Date.parse(NOW) - n * 86_400_000).toISOString()

function commitAt(
    r: Repo,
    when: string,
    message: string,
    files: Record<string, string> = {},
): void {
    process.env.GIT_COMMITTER_DATE = when
    process.env.GIT_AUTHOR_DATE = when
    r.commit(message, files)
}

function tagAt(r: Repo, when: string, name: string): void {
    process.env.GIT_COMMITTER_DATE = when
    process.env.GIT_AUTHOR_DATE = when
    r.git('tag', name)
}

const ctx = (world: Parameters<typeof ghCtx>[1] = {}) => ghCtx(NOW, world)

const v = (text: string) => parseVersion(text)!

test('semver compares prereleases below their release and numbers numerically', () => {
    expect(compareVersions(v('1.10.0'), v('1.9.0'))).toBe(1)
    expect(compareVersions(v('2.0.0-rc.1'), v('2.0.0'))).toBe(-1)
    expect(compareVersions(v('2.0.0-rc.2'), v('2.0.0-rc.10'))).toBe(-1)
    expect(compareVersions(v('1.2'), v('1.2.0'))).toBe(0)
    expect(parseVersion('latest')).toBeNull()
})

test('release/version-mismatch aligns every file on the highest version through a recipe', async () => {
    const r = repo({
        files: {
            'package.json': '{\n  "name": "shop",\n  "version": "1.2.0"\n}\n',
            'package-lock.json':
                '{\n  "name": "shop",\n  "version": "1.2.0",\n  "packages": {\n    "": {\n      "name": "shop",\n      "version": "1.2.0"\n    }\n  }\n}\n',
            VERSION: '1.4.0\n',
            'Cargo.toml':
                '[package]\nname = "shop"\nversion = "1.3.1"\n\n[dependencies]\nserde = "1"\n',
            'Cargo.lock': '[[package]]\nname = "shop"\nversion = "1.3.1"\n',
            'pyproject.toml': '[project]\nname = "shop"\nversion = "1.4.0"\n',
            'app/build.gradle.kts':
                'android {\n  defaultConfig {\n    versionName = "1.3"\n    versionCode = 4\n  }\n}\n',
        },
    })
    const [found] = await releaseVersionMismatch.run(appOf(r), ctx())
    expect(found).toMatchObject({
        kind: 'version-mismatch',
        subject: '.',
        severity: 'low',
        fix: 'deterministic',
    })
    expect(found?.evidence).toMatchObject({ target: '1.4.0' })
    const writes = Object.fromEntries(
        (found?.recipe?.writes ?? []).map((w) => [w.path, w.content]),
    )
    expect(Object.keys(writes).toSorted()).toEqual([
        'Cargo.lock',
        'Cargo.toml',
        'app/build.gradle.kts',
        'package-lock.json',
        'package.json',
    ])
    expect(writes['package.json']).toContain('"version": "1.4.0"')
    expect(writes['package-lock.json']?.match(/1\.4\.0/g)).toHaveLength(2)
    expect(writes['Cargo.toml']).toContain('version = "1.4.0"')
    expect(writes['Cargo.toml']).toContain('serde = "1"')
    expect(writes['Cargo.lock']).toContain('version = "1.4.0"')
    expect(writes['app/build.gradle.kts']).toContain('versionName = "1.4.0"')
    expect(found?.recipe?.commands).toEqual([])
    expect(found?.recipe?.allowedPaths.toSorted()).toEqual(
        Object.keys(writes).toSorted(),
    )
})

test('release/version-mismatch stays quiet when files agree, when the flake reads VERSION and when a version is not a version', async () => {
    const same = repo({
        files: {
            'package.json': '{"version": "1.0"}',
            VERSION: '1.0.0\n',
        },
    })
    expect(await releaseVersionMismatch.run(appOf(same), ctx())).toEqual([])
    const flake = repo({
        files: {
            VERSION: '2.0.0\n',
            'flake.nix':
                'let version = pkgs.lib.fileContents ./VERSION; in { version = "0.0.1"; }',
        },
    })
    expect(await releaseVersionMismatch.run(appOf(flake), ctx())).toEqual([])
    const odd = repo({
        files: { VERSION: 'main\n', 'package.json': '{"version": "3.0.0"}' },
    })
    expect(await releaseVersionMismatch.run(appOf(odd), ctx())).toEqual([])
    const ambiguous = repo({
        files: {
            VERSION: '2.0.0\n',
            'flake.nix': 'version = "1.0.0";\nversion = "1.1.0";',
        },
    })
    expect(await releaseVersionMismatch.run(appOf(ambiguous), ctx())).toEqual(
        [],
    )
})

test('release/version-mismatch reads the version of the flake when it is spelled in it', async () => {
    const r = repo({
        files: {
            VERSION: '1.0.0\n',
            'flake.nix': '{ pname = "shop"; version = "0.9.0"; }\n',
        },
    })
    const [found] = await releaseVersionMismatch.run(appOf(r), ctx())
    expect(found?.recipe?.writes).toEqual([
        {
            path: 'flake.nix',
            content: '{ pname = "shop"; version = "1.0.0"; }\n',
        },
    ])
})

test('release/version-mismatch reports one finding per configured path', async () => {
    const r = repo({
        files: {
            '.maintain.toml': '[release]\npaths = ["web", "api"]\n',
            'web/package.json': '{"version": "1.0.0"}',
            'web/VERSION': '1.1.0',
            'api/package.json': '{"version": "2.0.0"}',
            'api/VERSION': '2.0.0',
        },
    })
    const found = await releaseVersionMismatch.run(appOf(r), ctx())
    expect(found.map((f) => f.subject)).toEqual(['web'])
    expect(found[0]?.recipe?.writes).toEqual([
        { path: 'web/package.json', content: '{"version": "1.1.0"}' },
    ])
})

test('release recipes pass the path policy of the release watcher and nothing else', () => {
    const row = kindPaths({
        detector: 'release/version-mismatch',
        watcher: 'release',
        fix: 'deterministic',
        detail: '',
    } as never)
    const allows = (path: string) =>
        row.allow.some((glob) => new Bun.Glob(glob).match(path))
    expect(allows('VERSION')).toBe(true)
    expect(allows('app/build.gradle.kts')).toBe(true)
    expect(allows('src/index.ts')).toBe(false)
    expect(allows('.github/workflows/ci.yml')).toBe(false)
})

test('release/tag-behind counts only changes people can see, sums their types and ages by the oldest', async () => {
    const r = repo()
    commitAt(r, daysAgo(80), 'feat: first release')
    tagAt(r, daysAgo(80), 'v1.0.0')
    commitAt(r, daysAgo(40), 'chore: bump tools')
    commitAt(r, daysAgo(35), 'feat(ui): add dark mode')
    commitAt(r, daysAgo(20), 'fix: wrong total')
    commitAt(r, daysAgo(10), 'fix(api)!: drop the old route')
    commitAt(r, daysAgo(5), 'docs: update readme')
    commitAt(r, daysAgo(2), 'a commit without a prefix')
    const [found] = await releaseTagBehind.run(appOf(r), ctx())
    expect(found).toMatchObject({
        kind: 'tag-behind',
        subject: '.',
        severity: 'low',
        fix: 'none',
    })
    expect(found?.evidence).toMatchObject({
        tag: 'v1.0.0',
        count: 3,
        oldestDays: 35,
        types: { feat: 1, fix: 2 },
    })
    expect(found?.detail).toContain('2 fix, 1 feat')
})

test('release/tag-behind is info below 30 days, silent without a tag or visible change, and follows semver order', async () => {
    const none = repo()
    commitAt(none, daysAgo(2), 'feat: something')
    expect(await releaseTagBehind.run(appOf(none), ctx())).toEqual([])

    const quiet = repo()
    commitAt(quiet, daysAgo(60), 'feat: one')
    tagAt(quiet, daysAgo(60), 'v1.0.0')
    commitAt(quiet, daysAgo(3), 'chore: deps')
    expect(await releaseTagBehind.run(appOf(quiet), ctx())).toEqual([])

    const r = repo()
    commitAt(r, daysAgo(90), 'feat: one')
    tagAt(r, daysAgo(90), 'v1.9.0')
    commitAt(r, daysAgo(60), 'feat: two')
    tagAt(r, daysAgo(60), 'v1.10.0')
    commitAt(r, daysAgo(50), 'feat: three')
    tagAt(r, daysAgo(50), 'v2.0.0-rc.1')
    commitAt(r, daysAgo(4), 'perf: faster list')
    const [found] = await releaseTagBehind.run(appOf(r), ctx())
    expect(found?.severity).toBe('info')
    expect(found?.evidence).toMatchObject({ tag: 'v2.0.0-rc.1', count: 1 })
})

test('release/tag-behind skips build-only scopes and counts from a release branch that ships past the tag', async () => {
    const r = repo()
    commitAt(r, daysAgo(60), 'feat: one')
    tagAt(r, daysAgo(60), 'v1.0.0')
    commitAt(r, daysAgo(50), 'fix(deps): bump a library')
    commitAt(r, daysAgo(49), 'fix(ci): pin the runner')
    commitAt(r, daysAgo(48), 'fix(lint): satisfy the new rule')
    expect(await releaseTagBehind.run(appOf(r), ctx())).toEqual([])
    commitAt(r, daysAgo(40), 'feat(ui): add dark mode')
    commitAt(r, daysAgo(39), 'fix(ci)!: change the runner contract')
    const [before] = await releaseTagBehind.run(appOf(r), ctx())
    expect(before?.evidence).toMatchObject({ count: 2 })
    r.git('branch', 'release')
    commitAt(r, daysAgo(1), 'fix: wrong total')
    const [after] = await releaseTagBehind.run(appOf(r), ctx())
    expect(after?.evidence).toMatchObject({ count: 1, types: { fix: 1 } })
    expect(after?.severity).toBe('info')
})

test('release/tag-behind limits a monorepo path to its own commits and its own tags', async () => {
    const r = repo({
        files: { '.maintain.toml': '[release]\npaths = ["web"]\n' },
    })
    commitAt(r, daysAgo(50), 'feat(web): start', { 'web/a.txt': '1' })
    tagAt(r, daysAgo(50), 'web@v1.0.0')
    commitAt(r, daysAgo(10), 'feat(api): other thing', { 'api/a.txt': '1' })
    expect(await releaseTagBehind.run(appOf(r), ctx())).toEqual([])
    commitAt(r, daysAgo(9), 'fix(web): label', { 'web/a.txt': '2' })
    const [found] = await releaseTagBehind.run(appOf(r), ctx())
    expect(found).toMatchObject({ subject: 'web' })
    expect(found?.evidence).toMatchObject({ tag: 'web@v1.0.0', count: 1 })
})

test('release/branch-drift reports a release branch that lacks the latest tag and only then', async () => {
    const none = repo()
    commitAt(none, daysAgo(10), 'feat: one')
    tagAt(none, daysAgo(10), 'v1.0.0')
    expect(await releaseBranchDrift.run(appOf(none), ctx())).toEqual([])

    const r = repo()
    commitAt(r, daysAgo(20), 'feat: one')
    r.git('branch', 'release')
    commitAt(r, daysAgo(10), 'feat: two')
    commitAt(r, daysAgo(9), 'fix: three')
    tagAt(r, daysAgo(9), 'v1.1.0')
    const [found] = await releaseBranchDrift.run(appOf(r), ctx())
    expect(found).toMatchObject({
        kind: 'branch-drift',
        subject: 'release',
        severity: 'low',
        fix: 'none',
    })
    expect(found?.evidence).toMatchObject({ tag: 'v1.1.0', behind: 2 })
    r.git('branch', '-f', 'release', 'main')
    expect(await releaseBranchDrift.run(appOf(r), ctx())).toEqual([])
})

function releases(entries: { tag: string; assets: number; draft?: boolean }[]) {
    return entries.map((e) => ({
        tag_name: e.tag,
        draft: e.draft ?? false,
        assets: Array.from({ length: e.assets }, (_, i) => ({
            name: `shop-${e.tag}-linux${i}.tar.gz`,
        })),
    }))
}

function releaseCtx(
    list: ReturnType<typeof releases>,
    world: Parameters<typeof ghCtx>[1] = {},
) {
    const base = ghCtx(NOW, world)
    return {
        ...base,
        async exec(...args: Parameters<typeof base.exec>) {
            if (
                args[0] === 'gh'
                && args[1]?.[1]?.startsWith('repos/o/r/releases')
            )
                return {
                    code: 0,
                    stdout: JSON.stringify(list),
                    stderr: '',
                    timedOut: false,
                }
            return base.exec(...args)
        },
    }
}

function tagged() {
    const r = repo()
    githubRepoFixture(r)
    commitAt(r, daysAgo(40), 'feat: one')
    tagAt(r, daysAgo(40), 'v1.0.0')
    commitAt(r, daysAgo(10), 'feat: two')
    tagAt(r, daysAgo(10), 'v1.1.0')
    return r
}

test('release/unpublished names a tag without a release, a red workflow on the tag and missing files', async () => {
    const r = tagged()
    const missing = await releaseUnpublished.run(
        appOf(r),
        releaseCtx(releases([{ tag: 'v1.0.0', assets: 3 }])),
    )
    expect(missing).toHaveLength(1)
    expect(missing[0]).toMatchObject({
        kind: 'unpublished',
        subject: 'v1.1.0',
        severity: 'medium',
        fix: 'none',
    })
    expect(missing[0]?.detail).toContain('v1.1.0 has no GitHub release')

    const draft = await releaseUnpublished.run(
        appOf(r),
        releaseCtx(
            releases([
                { tag: 'v1.0.0', assets: 3 },
                { tag: 'v1.1.0', assets: 3, draft: true },
            ]),
        ),
    )
    expect(draft[0]?.detail).toContain('only a draft')

    const fewer = await releaseUnpublished.run(
        appOf(r),
        releaseCtx(
            releases([
                { tag: 'v1.0.0', assets: 3 },
                { tag: 'v1.1.0', assets: 2 },
            ]),
        ),
    )
    expect(fewer[0]?.detail).toContain(
        'v1.1.0 lacks shop-v1.0.0-linux2.tar.gz, which v1.0.0 had',
    )

    const red = await releaseUnpublished.run(
        appOf(r),
        releaseCtx(
            releases([
                { tag: 'v1.0.0', assets: 3 },
                { tag: 'v1.1.0', assets: 3 },
            ]),
            {
                runs: [
                    {
                        ...apiRun({
                            id: 5,
                            conclusion: 'failure',
                            createdAt: daysAgo(10),
                        }),
                        name: 'Release',
                        head_branch: 'v1.1.0',
                    },
                ],
            },
        ),
    )
    expect(red[0]?.detail).toBe('Release failed on v1.1.0.')
    expect(red[0]?.evidence).toMatchObject({ failing: ['Release'] })
})

test('release/unpublished is quiet when everything is published, for fresh tags, repos without releases and prereleases', async () => {
    const r = tagged()
    const full = releases([
        { tag: 'v1.0.0', assets: 3 },
        { tag: 'v1.1.0', assets: 3 },
    ])
    expect(await releaseUnpublished.run(appOf(r), releaseCtx(full))).toEqual([])
    expect(await releaseUnpublished.run(appOf(r), releaseCtx([]))).toEqual([])
    const screenshots = releases([
        { tag: 'v1.0.0', assets: 1 },
        { tag: 'v1.1.0', assets: 1 },
    ])
    screenshots[0]?.assets.push({ name: 'tour.webp' })
    expect(
        await releaseUnpublished.run(appOf(r), releaseCtx(screenshots)),
    ).toEqual([])

    const fresh = repo()
    githubRepoFixture(fresh)
    commitAt(fresh, daysAgo(0.02), 'feat: one')
    tagAt(fresh, daysAgo(0.02), 'v1.0.0')
    expect(
        await releaseUnpublished.run(
            appOf(fresh),
            releaseCtx(releases([{ tag: 'v0.9.0', assets: 1 }])),
        ),
    ).toEqual([])

    const local = repo()
    commitAt(local, daysAgo(10), 'feat: one')
    tagAt(local, daysAgo(10), 'v1.0.0')
    expect(
        await releaseUnpublished.run(
            appOf(local, { remote: null }),
            releaseCtx([]),
        ),
    ).toEqual([])
})

test('the release detectors are registered for the release watcher', () => {
    expect(RELEASE_DETECTORS.map((d) => d.id)).toEqual([
        'release/version-mismatch',
        'release/tag-behind',
        'release/unpublished',
        'release/branch-drift',
    ])
    expect(RELEASE_DETECTORS.every((d) => d.watcher === 'release')).toBe(true)
})
