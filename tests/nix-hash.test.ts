import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, test } from 'bun:test'
import { realCtx } from '../src/core/ctx.ts'
import { FAKE_HASH, buildFlake, refreshNixHashes } from '../src/fix/nix-hash.ts'
import { flakeInputStale } from '../src/detectors/deps/flake-input-stale.ts'
import { nixHashStale } from '../src/detectors/deps/nix-hash-stale.ts'
import { appOf } from './gh-kit.ts'
import { type Repo, fakeCtx, makeRepo } from './kit.ts'

const repos: Repo[] = []
function repo(spec: Parameters<typeof makeRepo>[0]): Repo {
    const r = makeRepo(spec)
    repos.push(r)
    return r
}
afterEach(() => {
    for (const r of repos.splice(0)) r.cleanup()
})

const HASH = 'sha256-16Wo9T5z253ly0PVqfLCedOEzeuW636O27ic5UKphx4='
const PACKAGE = `{ stdenv }: stdenv.mkDerivation { outputHash = "${HASH}"; }\n`
const LOCK = (n: number) => `{"lockfileVersion":1,"n":${n}}\n`

const nixApp = (r: Repo) => appOf(r, { stacks: ['bun', 'nix'] })

test('nix-hash-stale: a lockfile changed after the hash that pins it is stale, with the refresh as its recipe', async () => {
    const r = repo({
        files: { 'nix/package.nix': PACKAGE, 'bun.lock': LOCK(1) },
    })
    r.commit('chore: bump deps', { 'bun.lock': LOCK(2) })
    const [found] = await nixHashStale.run(nixApp(r), realCtx({ quiet: true }))
    expect(found).toMatchObject({
        kind: 'nix-hash-stale',
        subject: 'nix/package.nix',
        fix: 'deterministic',
        evidence: {
            stale: [{ hashFile: 'nix/package.nix', lockfile: 'bun.lock' }],
        },
        recipe: {
            commands: [['@maintain/nix-hash', 'nix/package.nix']],
            allowedPaths: ['nix/package.nix'],
            network: true,
        },
    })
})

test('nix-hash-stale: nothing when the hash was set in or after the lockfile commit, or no hash is pinned', async () => {
    const same = repo({
        files: { 'nix/package.nix': PACKAGE, 'bun.lock': LOCK(1) },
    })
    expect(
        await nixHashStale.run(nixApp(same), realCtx({ quiet: true })),
    ).toEqual([])
    same.commit('chore: bump deps', { 'bun.lock': LOCK(2) })
    same.commit('chore: refresh hash', {
        'nix/package.nix': PACKAGE.replace(HASH, `sha256-${'B'.repeat(43)}=`),
    })
    expect(
        await nixHashStale.run(nixApp(same), realCtx({ quiet: true })),
    ).toEqual([])
    const bare = repo({ files: { 'bun.lock': LOCK(1) } })
    bare.commit('chore: bump', { 'bun.lock': LOCK(2) })
    expect(
        await nixHashStale.run(nixApp(bare), realCtx({ quiet: true })),
    ).toEqual([])
})

test("nix-hash-stale: the repo's own refresh script comes first in the recipe", async () => {
    const r = repo({
        files: {
            'nix/package.nix': PACKAGE,
            'bun.lock': LOCK(1),
            'nix/refresh-deps-hash.sh':
                '#!/usr/bin/env bash\nsed -i s/x/y/ nix/package.nix\n',
        },
    })
    r.commit('chore: bump deps', { 'bun.lock': LOCK(2) })
    const [found] = await nixHashStale.run(nixApp(r), realCtx({ quiet: true }))
    expect(found?.recipe?.commands).toEqual([
        ['@maintain/nix-hash-script', 'bash', 'nix/refresh-deps-hash.sh'],
        ['@maintain/nix-hash', 'nix/package.nix'],
    ])
})

test('flake-input update refreshes the nix hash in the same recipe', async () => {
    const lock = JSON.stringify({
        root: 'root',
        version: 7,
        nodes: {
            root: { inputs: { nixpkgs: 'nixpkgs' } },
            nixpkgs: {
                locked: {
                    type: 'github',
                    owner: 'acme',
                    repo: 'pkgs',
                    rev: 'abc',
                    lastModified: 1_000_000_000,
                },
            },
        },
    })
    const r = repo({
        files: {
            'flake.lock': lock,
            'flake.nix': '{}',
            'nix/package.nix': PACKAGE,
        },
    })
    const found = await flakeInputStale.run(nixApp(r), realCtx({ quiet: true }))
    expect(found[0]?.recipe?.commands).toEqual([
        ['nix', 'flake', 'update', 'nixpkgs'],
        ['@maintain/nix-hash', 'nix/package.nix'],
    ])
    expect(found[0]?.recipe?.allowedPaths).toEqual([
        'flake.lock',
        'nix/package.nix',
    ])
})

test('nix-hash-stale: a hash file already being rewritten in the tree is not reported', async () => {
    const r = repo({
        files: { 'nix/package.nix': PACKAGE, 'bun.lock': LOCK(1) },
    })
    r.commit('chore: bump deps', { 'bun.lock': LOCK(2) })
    writeFileSync(
        `${r.path}/nix/package.nix`,
        PACKAGE.replace(HASH, `sha256-${'B'.repeat(43)}=`),
    )
    expect(await nixHashStale.run(nixApp(r), realCtx({ quiet: true }))).toEqual(
        [],
    )
})

test('nix-hash-stale: a go.mod edit alone, a test lockfile, or a script for another file is not a reason', async () => {
    const goHash = `{ vendorHash = "${HASH}"; }\n`
    const go = repo({
        files: { 'flake.nix': goHash, 'go.sum': 'a\n', 'go.mod': 'module x\n' },
    })
    go.commit('chore: go directive', { 'go.mod': 'module x\ngo 1.24\n' })
    expect(
        await nixHashStale.run(nixApp(go), realCtx({ quiet: true })),
    ).toEqual([])
    const e2e = repo({
        files: { 'nix/package.nix': PACKAGE, 'bun.lock': LOCK(1) },
    })
    e2e.commit('test: e2e deps', { 'tests/e2e/bun.lock': LOCK(2) })
    expect(
        await nixHashStale.run(nixApp(e2e), realCtx({ quiet: true })),
    ).toEqual([])
    const other = repo({
        files: {
            'nix/package.nix': PACKAGE,
            'bun.lock': LOCK(1),
            'nix/refresh-web-deps-hash.sh': 'echo nix/web-deps-hashes.nix\n',
        },
    })
    other.commit('chore: bump deps', { 'bun.lock': LOCK(2) })
    const [found] = await nixHashStale.run(
        nixApp(other),
        realCtx({ quiet: true }),
    )
    expect(found?.recipe?.commands).toEqual([
        ['@maintain/nix-hash', 'nix/package.nix'],
    ])
})

const twice = (a: string, b: string): string =>
    `{\n  one = { npmDepsHash = "${a}"; };\n  two = { npmDepsHash = "${b}"; };\n}\n`

describe('refreshNixHashes with the same hash on two lines', () => {
    const OLD = `sha256-${'Z'.repeat(43)}=`
    const FIRST = `sha256-${'B'.repeat(43)}=`
    const SECOND = `sha256-${'C'.repeat(43)}=`

    async function refresh(wanted: [string, string]) {
        const dir = mkdtempSync(join(tmpdir(), 'maintain-nixhash-'))
        try {
            writeFileSync(join(dir, 'pkg.nix'), twice(OLD, OLD))
            const ctx = fakeCtx({
                exec: {
                    'nix build --no-link --print-build-logs --no-accept-flake-config .#default':
                        (_args, opts) => {
                            const lines = readFileSync(
                                join(opts?.cwd as string, 'pkg.nix'),
                                'utf8',
                            ).split('\n')
                            const at = lines.findIndex((l) =>
                                l.includes(FAKE_HASH),
                            )
                            if (at < 0)
                                return { code: 1, stderr: 'no placeholder' }
                            return {
                                code: 1,
                                stderr: `got:    ${wanted[at - 1] as string}`,
                            }
                        },
                },
            })
            const result = await refreshNixHashes(
                {
                    read: async (file) => readFileSync(join(dir, file), 'utf8'),
                    write: async (file, text) =>
                        writeFileSync(join(dir, file), text),
                    build: () => buildFlake({ ctx }, dir, 1000),
                },
                ['pkg.nix'],
            )
            return { result, text: readFileSync(join(dir, 'pkg.nix'), 'utf8') }
        } finally {
            rmSync(dir, { recursive: true })
        }
    }

    test('both lines are refreshed, each to the hash nix reports for it', async () => {
        const { result, text } = await refresh([FIRST, SECOND])
        expect(result.ok).toBe(true)
        expect(text).toBe(twice(FIRST, SECOND))
    })

    test('a first line that was already right does not stop the second from being refreshed', async () => {
        const { result, text } = await refresh([OLD, SECOND])
        expect(result.ok).toBe(true)
        expect(text).toBe(twice(OLD, SECOND))
    })
})
