import { afterEach, expect, test } from 'bun:test'
import { ciUpdateBranchRed } from '../src/detectors/ci/update-branch.ts'
import { targetApp } from '../src/fix/clone.ts'
import { proofFocus } from '../src/fix/proof.ts'
import { apiRun, appOf, failedLog, ghCtx, githubRepoFixture } from './gh-kit.ts'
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
const ago = (days: number): string =>
    new Date(Date.parse(NOW) - days * 86_400_000).toISOString()
const HASH = 'sha256-16Wo9T5z253ly0PVqfLCedOEzeuW636O27ic5UKphx4='

const runs = [3, 2, 1].map((n) => ({
    ...apiRun({
        id: n,
        path: '.github/workflows/check.yml',
        conclusion: 'failure',
        createdAt: ago(n * 7),
    }),
    head_branch: 'update/packages',
}))

function world(log: string[]) {
    return {
        runs,
        jobs: {
            1: [
                {
                    id: 10,
                    name: 'build',
                    conclusion: 'failure',
                    steps: [{ name: 'Install', conclusion: 'failure' }],
                },
            ],
        },
        logs: { 1: failedLog('build', 'Install', log) },
    }
}

const NIX = `{ outputHash = "${HASH}"; }\n`

test('update-branch-red: a stale nix hash gets the refresh recipe, run on that branch', async () => {
    const r = repo({ files: { 'nix/package.nix': NIX, 'bun.lock': '{}\n' } })
    githubRepoFixture(r)
    const [found] = await ciUpdateBranchRed.run(
        appOf(r, { stacks: ['bun', 'nix'] }),
        ghCtx(
            NOW,
            world([
                'error: hash mismatch in fixed-output derivation',
                `         specified: ${HASH}`,
                `            got:    sha256-${'B'.repeat(43)}=`,
            ]),
        ),
    )
    expect(found).toMatchObject({
        fix: 'deterministic',
        evidence: { cause: 'nix-hash', branch: 'update/packages' },
        recipe: {
            commands: [['@maintain/nix-hash', 'nix/package.nix']],
            allowedPaths: ['nix/package.nix'],
        },
    })
    expect(proofFocus(found as never)).toBe('nix')
    expect(targetApp(appOf(r), found as never).defaultBranch).toBe('main')
    expect(
        targetApp(appOf(r), {
            ...found,
            detector: 'ci/update-branch-red',
        } as never).defaultBranch,
    ).toBe('update/packages')
})

test('update-branch-red: a frozen lockfile that is out of date is regenerated on the branch', async () => {
    const r = repo({ files: { 'bun.lock': '{}\n', 'package.json': '{}\n' } })
    githubRepoFixture(r)
    const [found] = await ciUpdateBranchRed.run(
        appOf(r, { stacks: ['bun'] }),
        ghCtx(
            NOW,
            world(['error: lockfile had changes, but lockfile is frozen']),
        ),
    )
    expect(found).toMatchObject({
        fix: 'deterministic',
        evidence: { cause: 'lockfile' },
        recipe: {
            commands: [['bun', 'install']],
            allowedPaths: ['bun.lock', 'package.json'],
        },
    })
})

test('update-branch-red: any other cause stays manual and names the failing step', async () => {
    const r = repo({ files: { 'bun.lock': '{}\n' } })
    githubRepoFixture(r)
    const [found] = await ciUpdateBranchRed.run(
        appOf(r),
        ghCtx(NOW, world(['TypeError: x is not a function'])),
    )
    expect(found).toMatchObject({
        fix: 'none',
        evidence: { cause: 'other', failingSteps: ['build: Install'] },
    })
    expect(found?.recipe).toBeUndefined()
    expect(found?.detail).toContain('build: Install')
})
