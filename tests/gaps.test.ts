import { afterEach, expect, test } from 'bun:test'
import { fakeCtx } from '../src/core/ctx.ts'
import { ciBotPr } from '../src/detectors/ci/pulls.ts'
import { ciUpdateBranchRed } from '../src/detectors/ci/update-branch.ts'
import { flakeInputStale } from '../src/detectors/deps/flake-input-stale.ts'
import { LS_FILES_ARGS } from '../src/detectors/deps/files.ts'
import { DETECTORS } from '../src/detectors/index.ts'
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
})

const NOW = '2026-03-10T12:00:00.000Z'
const DAY = 86_400_000
const ago = (minutes: number): string =>
    new Date(Date.parse(NOW) - minutes * 60_000).toISOString()
const days = (n: number): string => ago(n * 1440)

function lockedAt(daysOld: number, repoName: string) {
    return {
        locked: {
            lastModified: Math.floor((Date.parse(NOW) - daysOld * DAY) / 1000),
            rev: `rev-${repoName}`,
            owner: 'o',
            repo: repoName,
            type: 'github',
        },
    }
}

function flakeWorld(lock: unknown) {
    return fakeCtx({
        now: NOW,
        files: { '/repo/flake.lock': JSON.stringify(lock) },
        exec: {
            [`git ${LS_FILES_ARGS.join(' ')}`]: { stdout: 'flake.lock' },
        },
    })
}

const nixApp = { ...appOf({ path: '/repo' } as Repo), stacks: ['nix' as const] }

test('an old input brought by a direct input is reported inside the direct input finding', async () => {
    const lock = {
        root: 'root',
        version: 7,
        nodes: {
            root: { inputs: { nixpkgs: 'nixpkgs', eden: 'eden' } },
            nixpkgs: lockedAt(40, 'nixpkgs'),
            eden: {
                ...lockedAt(36, 'eden'),
                inputs: {
                    'flake-compat': 'flake-compat',
                    nixpkgs: ['nixpkgs'],
                },
            },
            'flake-compat': lockedAt(350, 'flake-compat'),
        },
    }
    const found = await flakeInputStale.run(nixApp, flakeWorld(lock))
    expect(found.map((f) => f.subject)).toEqual(['eden', 'nixpkgs'])
    const eden = found[0]!
    expect(eden).toMatchObject({
        severity: 'medium',
        title: 'The tool eden your app is built with is 36 days old',
        recipe: { commands: [['nix', 'flake', 'update', 'eden']] },
        evidence: {
            ageDays: 36,
            alsoOld: [
                { node: 'flake-compat', ageDays: 350, rev: 'rev-flake-compat' },
            ],
        },
    })
    expect(eden.detail).toContain('Also old, brought by eden: flake-compat')
    expect(found[1]).toMatchObject({
        severity: 'low',
        evidence: { alsoOld: [] },
    })
})

test('a fresh direct input that brings an old one is still reported, with the transitive named', async () => {
    const lock = {
        root: 'root',
        nodes: {
            root: { inputs: { app: 'app' } },
            app: { ...lockedAt(5, 'app'), inputs: { compat: 'compat' } },
            compat: lockedAt(120, 'compat'),
        },
    }
    const [finding, ...rest] = await flakeInputStale.run(
        nixApp,
        flakeWorld(lock),
    )
    expect(rest).toEqual([])
    expect(finding).toMatchObject({
        severity: 'medium',
        title: 'The tool app your app is built with relies on old parts',
        evidence: { alsoOld: [{ node: 'compat', ageDays: 120 }] },
    })
    expect(finding?.evidence).not.toHaveProperty('ageDays')
})

test('an input that is also direct is not listed as brought by another', async () => {
    const lock = {
        root: 'root',
        nodes: {
            root: { inputs: { nixpkgs: 'nixpkgs', other: 'other' } },
            nixpkgs: lockedAt(5, 'nixpkgs'),
            other: { ...lockedAt(5, 'other'), inputs: { nixpkgs: 'nixpkgs' } },
        },
    }
    expect(await flakeInputStale.run(nixApp, flakeWorld(lock))).toEqual([])
})

const pull = (n: number, createdDays: number) => ({
    number: n,
    title: `Bump ${n}`,
    user: { login: 'dependabot[bot]', type: 'Bot' },
    draft: false,
    created_at: days(createdDays),
    updated_at: days(createdDays),
    html_url: `https://github.com/o/r/pull/${n}`,
    head: { sha: `h${n}` },
})
const red = [{ name: 'check', status: 'completed', conclusion: 'failure' }]

test('a bot pull request red for more than 7 days rises to medium', async () => {
    const r = repo()
    githubRepoFixture(r)
    const found = await ciBotPr.run(
        appOf(r),
        ghCtx(NOW, {
            pulls: [pull(1, 4), pull(2, 7), pull(3, 8), pull(4, 28)],
            checks: { h1: red, h2: red, h3: red, h4: red },
        }),
    )
    expect(found.map((f) => [f.subject, f.severity])).toEqual([
        ['#1', 'low'],
        ['#2', 'low'],
        ['#3', 'medium'],
        ['#4', 'medium'],
    ])
})

function branchRun(
    id: number,
    branch: string,
    conclusion: string,
    at: number,
    path = '.github/workflows/check.yml',
) {
    return {
        ...apiRun({ id, path, conclusion, createdAt: days(at) }),
        head_branch: branch,
    }
}

test('ci/update-branch-red reports an update branch once after 3 failures in a row', async () => {
    const r = repo()
    githubRepoFixture(r)
    const runs = [
        branchRun(1, 'update/packages', 'failure', 21),
        branchRun(2, 'update/packages', 'failure', 14),
        branchRun(3, 'update/packages', 'failure', 7),
        branchRun(
            4,
            'update/packages',
            'failure',
            7,
            '.github/workflows/b.yml',
        ),
        branchRun(5, 'main', 'failure', 1),
        branchRun(6, 'feature/x', 'failure', 1),
        branchRun(7, 'feature/x', 'failure', 2),
        branchRun(8, 'feature/x', 'failure', 3),
    ]
    const found = await ciUpdateBranchRed.run(
        appOf(r, { tier: 'prod' }),
        ghCtx(NOW, { runs }),
    )
    expect(found).toHaveLength(1)
    expect(found[0]).toMatchObject({
        kind: 'update-branch-red',
        subject: 'update/packages',
        severity: 'medium',
        fix: 'none',
        title: 'Automatic updates have failed 3 times in a row',
        evidence: {
            branch: 'update/packages',
            workflows: [
                {
                    path: '.github/workflows/check.yml',
                    failedSince: days(21),
                },
            ],
        },
    })
})

test('ci/update-branch-red stays quiet when a run in the last 3 passed or fewer than 3 ran', async () => {
    const r = repo()
    githubRepoFixture(r)
    const runs = [
        branchRun(1, 'update/a', 'failure', 21),
        branchRun(2, 'update/a', 'success', 14),
        branchRun(3, 'update/a', 'failure', 7),
        branchRun(4, 'update/b', 'failure', 14),
        branchRun(5, 'update/b', 'failure', 7),
        { ...branchRun(6, 'update/c', 'failure', 1), status: 'in_progress' },
    ]
    expect(await ciUpdateBranchRed.run(appOf(r), ghCtx(NOW, { runs }))).toEqual(
        [],
    )
})

test('ci/update-branch-red is registered', () => {
    expect(DETECTORS.map((d) => d.id)).toContain('ci/update-branch-red')
})
