import { expect, test } from 'bun:test'
import { chmodSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { cli, makeHome, makeRepo } from './kit.ts'
import { fakeCtx, type FakeCtx } from '../src/core/ctx.ts'
import { parseRepoConfig } from '../src/core/policy.ts'
import { discard } from '../src/core/discard.ts'
import type { App } from '../src/core/registry.ts'
import type { Stack } from '../src/core/types.ts'
import { ageInDays, isCooledDown } from '../src/detectors/deps/cooldown.ts'
import { LS_FILES_ARGS } from '../src/detectors/deps/files.ts'
import { flakeInputStale } from '../src/detectors/deps/flake-input-stale.ts'
import { plannedBeforeLockfile } from '../src/detectors/deps/tool.ts'
import {
    lockfileDrift,
    lockfileMissing,
} from '../src/detectors/deps/lockfile.ts'
import { GO_LIST } from '../src/detectors/deps/ecosystems/go.ts'
import { outdated } from '../src/detectors/deps/outdated.ts'
import { EOL_TAKEN_ON, runtimeEol } from '../src/detectors/deps/runtime-eol.ts'

const NOW = '2026-12-15T12:00:00.000Z'
const DAY = 86_400_000
const ago = (days: number, hours = 0): string =>
    new Date(Date.parse(NOW) - days * DAY - hours * 3_600_000).toISOString()

function app(stacks: Stack[]): App {
    return {
        id: 'work',
        name: 'work',
        path: '/repo',
        remote: null,
        defaultBranch: 'main',
        stacks,
        tier: 'prod',
        policy: {},
        paused: false,
        addedAt: NOW,
    }
}

function world(
    files: Record<string, string>,
    extra: {
        exec?: Parameters<typeof fakeCtx>[0] extends infer O ?
            NonNullable<O extends { exec?: infer E } ? E : never>
        :   never
        fetch?: Record<string, { status?: number; json?: unknown }>
    } = {},
): FakeCtx {
    return fakeCtx({
        now: NOW,
        files: Object.fromEntries(
            Object.entries(files).map(([name, text]) => [
                `/repo/${name}`,
                text,
            ]),
        ),
        exec: {
            [`git ${LS_FILES_ARGS.join(' ')}`]: {
                stdout: Object.keys(files).join('\0'),
            },
            ...extra.exec,
        },
        fetch: extra.fetch,
    })
}

const flakeLock = (days: number, input = 'nixpkgs'): string =>
    JSON.stringify({
        root: 'root',
        version: 7,
        nodes: {
            root: { inputs: { [input]: input } },
            [input]: {
                locked: {
                    lastModified: Math.floor(
                        (Date.parse(NOW) - days * DAY) / 1000,
                    ),
                    rev: 'abc123',
                    owner: 'NixOS',
                    repo: 'nixpkgs',
                    type: 'github',
                },
            },
        },
    })

test('flake input age: 30 days is fine, 31 is low, 90 is low, 91 is medium', async () => {
    const run = async (days: number) =>
        flakeInputStale.run(
            app(['nix']),
            world({ 'flake.lock': flakeLock(days) }),
        )
    expect(await run(30)).toEqual([])
    const [low] = await run(31)
    expect(low).toMatchObject({
        kind: 'flake-input-stale',
        subject: 'nixpkgs',
        severity: 'low',
        fix: 'deterministic',
        recipe: {
            commands: [['nix', 'flake', 'update', 'nixpkgs']],
            allowedPaths: ['flake.lock'],
        },
        evidence: { rev: 'abc123', ageDays: 31, url: 'github:NixOS/nixpkgs' },
    })
    expect((await run(90))[0]!.severity).toBe('low')
    expect((await run(91))[0]!.severity).toBe('medium')
})

test('flakeMaxAgeDays in .maintain.toml moves the flake threshold', async () => {
    const ctx = world({
        'flake.lock': flakeLock(10),
        '.maintain.toml': '[deps]\nflakeMaxAgeDays = 7\n',
    })
    expect(await flakeInputStale.run(app(['nix']), ctx)).toHaveLength(1)
})

test('a malformed [deps] table is an error naming the key', () => {
    expect(() =>
        parseRepoConfig('.maintain.toml', '[deps]\nflakeMaxAgeDays = "x"'),
    ).toThrow('deps.flakeMaxAgeDays')
    expect(() => parseRepoConfig('.maintain.toml', '[deps]\nnope = 1')).toThrow(
        'deps.nope',
    )
})

test('cooldown edges: five days old is proposed, four days and 23 hours is not', () => {
    const now = new Date(NOW)
    expect(isCooledDown(ago(5), now, 5)).toBe(true)
    expect(isCooledDown(ago(4, 23), now, 5)).toBe(false)
    expect(ageInDays(ago(4, 23), now)).toBe(4)
})

const packument = (versions: Record<string, string>, latest: string) => ({
    json: {
        'dist-tags': { latest },
        time: versions,
        versions: Object.fromEntries(Object.keys(versions).map((v) => [v, {}])),
    },
})

const bunLock = `{
  "lockfileVersion": 1,
  "workspaces": { "": { "name": "x", "dependencies": { "a": "^1.0.0", "b": "^1.2.0", "c": "^0.3.0" }, "devDependencies": { "@t/d": "2.0.0" } } },
  "packages": {
    "a": ["a@1.0.0", "", {}, "x"],
    "b": ["b@1.2.0", "", {}, "x"],
    "c": ["c@0.3.0", "", {}, "x"],
    "@t/d": ["@t/d@2.0.0", "", {}, "x"],
  },
}`

function npmWorld() {
    return world(
        {
            'package.json': JSON.stringify({
                dependencies: { a: '^1.0.0', b: '^1.2.0', c: '^0.3.0' },
                devDependencies: { '@t/d': '2.0.0' },
            }),
            'bun.lock': bunLock,
        },
        {
            fetch: {
                'https://registry.npmjs.org/a': packument(
                    {
                        '1.0.0': ago(400),
                        '1.0.1': ago(30),
                        '1.1.0': ago(20),
                        '3.0.0': ago(10),
                    },
                    '3.0.0',
                ),
                'https://registry.npmjs.org/b': packument(
                    { '1.2.0': ago(400), '1.2.1': ago(5), '1.2.2': ago(4, 23) },
                    '1.2.2',
                ),
                'https://registry.npmjs.org/c': packument(
                    { '0.3.0': ago(400), '0.4.0': ago(40) },
                    '0.4.0',
                ),
                'https://registry.npmjs.org/@t%2Fd': packument(
                    { '2.0.0': ago(400), '2.0.1': ago(1) },
                    '2.0.1',
                ),
            },
        },
    )
}

test('outdated makes one change of the small updates and keeps major ones apart, with cooldown and explicit-target recipes', async () => {
    const findings = await outdated.run(app(['bun']), npmWorld())
    expect(findings.map((f) => f.subject)).toEqual([
        'small',
        'package.json:major',
    ])
    const [small, major] = findings as [
        (typeof findings)[0],
        (typeof findings)[0],
    ]
    expect(small).toMatchObject({
        severity: 'info',
        fix: 'deterministic',
        title: 'Update 2 building blocks',
        evidence: { class: 'minor' },
    })
    expect(small.evidence).toMatchObject({
        packages: [
            { name: 'a', target: '1.1.0' },
            {
                name: 'b',
                current: '1.2.0',
                wanted: '1.2.1',
                latest: '1.2.2',
                target: '1.2.1',
                targetReleased: ago(5).slice(0, 10),
            },
        ],
    })
    expect(small.recipe!.commands).toEqual([
        ['bun', 'add', 'a@1.1.0', 'b@1.2.1'],
    ])
    expect(small.recipe!.each).toEqual([
        [['bun', 'add', 'a@1.1.0']],
        [['bun', 'add', 'b@1.2.1']],
    ])
    expect(major).toMatchObject({ severity: 'low', fix: 'deterministic' })
    expect(major.recipe).toEqual({
        commands: [['bun', 'add', 'a@3.0.0', 'c@0.4.0']],
        each: [[['bun', 'add', 'a@3.0.0']], [['bun', 'add', 'c@0.4.0']]],
        allowedPaths: ['package.json', 'bun.lock'],
        network: true,
    })
    expect(major.evidence).toMatchObject({
        packages: [
            { name: 'a', target: '3.0.0' },
            { name: 'c', target: '0.4.0' },
        ],
    })
})

test('two outdated scans of the same world are identical', async () => {
    expect(await outdated.run(app(['bun']), npmWorld())).toEqual(
        await outdated.run(app(['bun']), npmWorld()),
    )
})

test('a package that security/vuln already covers is listed as covered and left out of the recipe', async () => {
    const known = {
        vulnerable: (name: string, version: string) =>
            name === 'b' && version === '1.2.0' ? 'bun.lock' : null,
    }
    const findings = await outdated.run(app(['bun']), npmWorld(), known)
    expect(findings.map((f) => f.subject)).toEqual([
        'small',
        'package.json:major',
    ])
})

test('a covered package next to an uncovered one is named in the detail and absent from the recipe', async () => {
    const known = {
        vulnerable: (name: string) => (name === 'a' ? 'bun.lock' : null),
    }
    const findings = await outdated.run(app(['bun']), npmWorld(), known)
    const major = findings.find((f) => f.subject === 'package.json:major')!
    expect(major.detail).toContain('1 more is handled with the security holes')
    expect(major.evidence).toMatchObject({
        packages: [
            { name: 'a', coveredBy: 'bun.lock' },
            { name: 'c', coveredBy: null },
        ],
    })
})

test('every deps recipe refreshes the nix hash when the repo pins one', async () => {
    const ctx = world(
        {
            'package.json': JSON.stringify({ dependencies: { b: '^1.2.0' } }),
            'bun.lock': bunLock,
            'nix/package.nix':
                'outputHash = "sha256-16Wo9T5z253ly0PVqfLCedOEzeuW636O27ic5UKphx4=";',
        },
        {
            fetch: {
                'https://registry.npmjs.org/b': packument(
                    { '1.2.0': ago(400), '1.2.1': ago(30) },
                    '1.2.1',
                ),
            },
        },
    )
    const [patch] = await outdated.run(app(['bun']), ctx)
    expect(patch?.recipe?.commands.at(-1)).toEqual([
        '@maintain/nix-hash',
        'nix/package.nix',
    ])
    expect(patch?.recipe?.allowedPaths).toContain('nix/package.nix')
})

test('an exact-pinned dev dependency is bumped with --dev --exact', async () => {
    const ctx = npmWorld()
    ctx.advance(4 * DAY)
    const patch = (await outdated.run(app(['bun']), ctx)).find(
        (f) => f.subject === 'small',
    )!
    expect(patch.recipe!.commands).toContainEqual([
        'bun',
        'add',
        '--dev',
        '--exact',
        '@t/d@2.0.1',
    ])
})

test('a registry failure is a failed run, not an empty result', async () => {
    const ctx = world(
        {
            'package.json': '{"dependencies":{"a":"^1.0.0"}}',
            'bun.lock': bunLock,
        },
        { fetch: { 'https://registry.npmjs.org/a': { status: 503 } } },
    )
    await expect(outdated.run(app(['bun']), ctx)).rejects.toThrow('503')
})

const goList = `{"Path":"example.com/me","Main":true}
{"Path":"github.com/x/lib","Version":"v1.2.0","Update":{"Path":"github.com/x/lib","Version":"v1.2.5","Time":"${ago(40)}"}}
{"Path":"github.com/x/young","Version":"v1.0.0","Update":{"Path":"github.com/x/young","Version":"v1.0.1","Time":"${ago(2)}"}}
{"Path":"github.com/x/ind","Version":"v1.0.0","Indirect":true,"Update":{"Path":"github.com/x/ind","Version":"v1.1.0"}}
`
const goKey = (manifest: string) => `sh -c ${GO_LIST} sh ${manifest}`

test('outdated reads go list output, skips indirect modules and applies the cooldown', async () => {
    const ctx = world(
        { 'go.mod': 'module example.com/me\n\ngo 1.26\n' },
        {
            exec: {
                [goKey('module example.com/me\n\ngo 1.26\n')]: {
                    stdout: goList,
                },
            },
        },
    )
    const findings = await outdated.run(app(['go']), ctx)
    expect(findings).toHaveLength(1)
    expect(findings[0]).toMatchObject({
        subject: 'small',
        recipe: {
            commands: [
                ['go', 'get', 'github.com/x/lib@v1.2.5'],
                ['go', 'mod', 'tidy'],
            ],
            allowedPaths: ['go.mod', 'go.sum'],
        },
    })
    expect(
        (findings[0]!.evidence as { waiting: unknown[] }).waiting,
    ).toMatchObject([{ name: 'github.com/x/young', version: 'v1.0.1' }])
})

test('go is never left to open the address a module names', () => {
    const bin = mkdtempSync(join(tmpdir(), 'TEST-go-'))
    const ask = (proxies: string) => {
        writeFileSync(
            join(bin, 'go'),
            `#!/bin/sh\nif [ "$1" = env ]; then echo '${proxies}'; else echo "$GOPROXY"; cat "\${2#-modfile=}"; fi\n`,
        )
        chmodSync(join(bin, 'go'), 0o755)
        const ran = Bun.spawnSync(['sh', '-c', GO_LIST, 'sh', 'module x\n'], {
            cwd: bin,
            env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
            stdin: Buffer.from(''),
        })
        return ran.stdout.toString()
    }
    expect(ask('https://proxy.golang.org,direct')).toBe(
        'https://proxy.golang.org\nmodule x\n',
    )
    expect(ask('direct|https://own.example')).toBe(
        'https://own.example\nmodule x\n',
    )
    expect(ask('direct')).toBe('off\nmodule x\n')
    discard(bin)
})

test('a failing go list is a failed run', async () => {
    const ctx = world(
        { 'go.mod': 'module x\n' },
        {
            exec: {
                [goKey('module x\n')]: { code: 1, stderr: 'no network' },
            },
        },
    )
    await expect(outdated.run(app(['go']), ctx)).rejects.toThrow('no network')
})

test('outdated reads Cargo.toml and Cargo.lock against the crates.io listing', async () => {
    const ctx = world(
        {
            'Cargo.toml':
                '[package]\nname = "x"\n\n[dependencies]\nserde = "1.0.100"\nclap = { version = "4.0.0", features = ["derive"] }\nlocal = { path = "../local" }\n',
            'Cargo.lock':
                '[[package]]\nname = "serde"\nversion = "1.0.100"\nsource = "registry+https://github.com/rust-lang/crates.io-index"\n\n[[package]]\nname = "clap"\nversion = "4.0.0"\nsource = "registry+https://github.com/rust-lang/crates.io-index"\n',
        },
        {
            fetch: {
                'https://crates.io/api/v1/crates/serde': {
                    json: {
                        crate: { max_stable_version: '1.0.200' },
                        versions: [
                            {
                                num: '1.0.200',
                                created_at: ago(30),
                                yanked: false,
                            },
                            {
                                num: '1.0.150',
                                created_at: ago(90),
                                yanked: true,
                            },
                        ],
                    },
                },
                'https://crates.io/api/v1/crates/clap': {
                    json: {
                        crate: { max_stable_version: '5.0.0' },
                        versions: [
                            {
                                num: '5.0.0',
                                created_at: ago(60),
                                yanked: false,
                            },
                        ],
                    },
                },
            },
        },
    )
    const findings = await outdated.run(app(['rust']), ctx)
    expect(findings.map((f) => f.subject)).toEqual([
        'small',
        'Cargo.toml:major',
    ])
    expect(findings[0]!.recipe!.commands).toEqual([
        [
            'cargo',
            'update',
            '--package',
            'serde@1.0.100',
            '--precise',
            '1.0.200',
        ],
    ])
    expect(findings[0]!.recipe!.allowedPaths).toEqual([
        'Cargo.toml',
        'Cargo.lock',
    ])
})

test('outdated reads pyproject.toml and uv.lock against PyPI', async () => {
    const ctx = world(
        {
            'pyproject.toml':
                '[project]\nname = "x"\nrequires-python = ">=3.12"\ndependencies = ["Requests>=2.30,<3", "attrs"]\n',
            'uv.lock':
                '[[package]]\nname = "requests"\nversion = "2.31.0"\n\n[[package]]\nname = "attrs"\nversion = "23.1.0"\n',
        },
        {
            fetch: {
                'https://pypi.org/pypi/requests/json': {
                    json: {
                        info: { version: '3.0.0' },
                        releases: {
                            '2.31.0': [{ upload_time_iso_8601: ago(500) }],
                            '2.32.0': [{ upload_time_iso_8601: ago(60) }],
                            '3.0.0': [{ upload_time_iso_8601: ago(9) }],
                        },
                    },
                },
                'https://pypi.org/pypi/attrs/json': {
                    json: {
                        info: { version: '23.1.0' },
                        releases: {
                            '23.1.0': [{ upload_time_iso_8601: ago(500) }],
                        },
                    },
                },
            },
        },
    )
    const findings = await outdated.run(app(['python']), ctx)
    expect(findings.map((f) => f.subject)).toEqual([
        'small',
        'pyproject.toml:major',
    ])
    expect(findings[0]!.recipe!.commands).toEqual([
        ['uv', 'lock', '--upgrade-package', 'Requests==2.32.0'],
    ])
})

test('lockfile-missing covers package.json, pyproject.toml and binary Cargo.toml', async () => {
    const ctx = world({
        'package.json': '{"dependencies":{"a":"1.0.0"}}',
        'lib/package.json': '{}',
        'pyproject.toml': '[project]\nname="x"\ndependencies=["attrs"]\n',
        'Cargo.toml': '[package]\nname="x"\n',
        'src/main.rs': 'fn main() {}',
        'tool/Cargo.toml': '[package]\nname="lib"\n',
        'tool/src/lib.rs': '',
    })
    const found = await lockfileMissing.run(app(['bun', 'python', 'rust']), ctx)
    expect(found.map((f) => f.subject)).toEqual([
        'package.json',
        'pyproject.toml',
        'Cargo.toml',
    ])
    expect(found[0]).toMatchObject({
        severity: 'medium',
        fix: 'deterministic',
        recipe: { commands: [['bun', 'install']] },
    })
})

test('lockfile-drift names dependencies absent from or changed in the lockfile', async () => {
    const ctx = world({
        'package.json': JSON.stringify({
            dependencies: { a: '^1.0.0', b: '^1.2.0', c: '^2.0.0', d: '1.0.0' },
            devDependencies: { '@t/d': '2.0.0' },
        }),
        'bun.lock': bunLock,
    })
    const [finding] = await lockfileDrift.run(app(['bun']), ctx)
    expect(finding).toMatchObject({
        kind: 'lockfile-drift',
        evidence: { missing: ['d'], changed: ['c'] },
        recipe: { commands: [['bun', 'install']] },
    })
    const clean = world({
        'package.json': JSON.stringify({
            dependencies: { a: '^1.0.0', b: '^1.2.0', c: '^0.3.0' },
            devDependencies: { '@t/d': '2.0.0' },
        }),
        'bun.lock': bunLock,
    })
    expect(await lockfileDrift.run(app(['bun']), clean)).toEqual([])
})

test('runtime-eol flags pinned runtimes past end of life and ignores ranges that allow a supported one', async () => {
    const ctx = world({
        '.nvmrc': 'v18.19.0\n',
        '.python-version': '3.9\n',
        'go.mod': 'module x\n\ngo 1.18\n',
        'package.json': '{"engines":{"node":">=18"}}',
        'pyproject.toml': '[project]\nrequires-python = ">=3.8"\n',
        'rust-toolchain.toml': '[toolchain]\nchannel = "stable"\n',
    })
    const found = await runtimeEol.run(app(['node']), ctx)
    expect(found.map((f) => `${f.subject} ${f.severity}`).toSorted()).toEqual([
        '.nvmrc:node high',
        '.python-version:python high',
        'go.mod:go high',
    ])
    expect(found[0]).toMatchObject({
        fix: 'agent',
        evidence: { tableTakenOn: EOL_TAKEN_ON },
    })
})

test('runtime-eol severity turns high six months after end of life', async () => {
    const files = { '.nvmrc': '25\n' }
    const at = async (now: string) => {
        const ctx = world(files)
        ctx.setNow(now)
        return runtimeEol.run(app(['node']), ctx)
    }
    expect((await at('2026-06-02T00:00:00Z'))[0]!.severity).toBe('medium')
    expect((await at('2026-12-15T00:00:00Z'))[0]!.severity).toBe('high')
})

test('the end-of-life table is refreshed within 180 days of the build date', () => {
    const age = (Date.now() - Date.parse(EOL_TAKEN_ON)) / DAY
    expect(age).toBeLessThan(180)
})

test('maintain scan --watcher deps on a temp repo lists a stale flake input', () => {
    const repo = makeRepo({
        files: {
            'flake.nix': '{}',
            'flake.lock': flakeLock(200),
            '.nvmrc': '18\n',
        },
    })
    const home = makeHome()
    try {
        cli(home, ['add', repo.path])
        const scan = cli(home, ['scan', '--watcher', 'deps', '--json'])
        expect(scan.code).toBe(0)
        const found = JSON.parse(
            cli(home, ['findings', '--watcher', 'deps', '--json']).stdout,
        ).findings
        expect(found.map((f: { kind: string }) => f.kind).toSorted()).toEqual([
            'flake-input-stale',
            'runtime-eol',
        ])
    } finally {
        home.cleanup()
        repo.cleanup()
    }
})

test("a repo's own hash refresh script runs before the placeholder build, found by name", async () => {
    const files = {
        'package.json': JSON.stringify({ dependencies: { b: '^1.2.0' } }),
        'bun.lock': bunLock,
        'nix/package.nix':
            'outputHash = "sha256-16Wo9T5z253ly0PVqfLCedOEzeuW636O27ic5UKphx4=";',
    }
    const fetch = {
        'https://registry.npmjs.org/b': packument(
            { '1.2.0': ago(400), '1.2.1': ago(30) },
            '1.2.1',
        ),
    }
    const named = world(
        {
            ...files,
            'nix/refresh-deps-hash.sh':
                '#!/usr/bin/env bash\nsed -i s/x/y/ nix/package.nix\n',
        },
        { fetch },
    )
    const [patch] = await outdated.run(app(['bun']), named)
    expect(patch?.recipe?.commands.slice(-2)).toEqual([
        ['@maintain/nix-hash-script', 'bash', 'nix/refresh-deps-hash.sh'],
        ['@maintain/nix-hash', 'nix/package.nix'],
    ])

    const viaPackage = world(
        {
            ...files,
            'package.json': JSON.stringify({
                dependencies: { b: '^1.2.0' },
                scripts: { 'nix:deps-hash': 'nix/refresh.sh' },
            }),
        },
        { fetch },
    )
    const [again] = await outdated.run(app(['bun']), viaPackage)
    expect(again?.recipe?.commands.at(-2)).toEqual([
        '@maintain/nix-hash-script',
        'bun',
        'run',
        'nix:deps-hash',
    ])

    const viaJust = world(
        {
            ...files,
            justfile: 'set shell := ["bash", "-c"]\n\nupdate-hash:\n    ./x\n',
        },
        { fetch },
    )
    const [third] = await outdated.run(app(['bun']), viaJust)
    expect(third?.recipe?.commands.at(-2)).toEqual([
        '@maintain/nix-hash-script',
        'just',
        'update-hash',
    ])
})

test('a major npm update has a recipe, so it is not handed to an agent', async () => {
    const major = (await outdated.run(app(['bun']), npmWorld())).find(
        (f) => f.subject === 'package.json:major',
    )
    expect(major).toMatchObject({ fix: 'deterministic' })
    expect(major?.recipe?.commands[0]?.slice(0, 2)).toEqual(['bun', 'add'])
})

test('outdated evidence carries no age text, so it does not change from one day to the next', async () => {
    const findings = await outdated.run(app(['bun']), npmWorld())
    expect(JSON.stringify(findings.map((f) => f.evidence))).not.toMatch(
        /days? ago|waiting,/,
    )
})

test('with no lockfile, updates wait for the change that adds one', async () => {
    const manifest = JSON.stringify({ dependencies: { a: '^1.0.0' } })
    const ctx = world({ 'package.json': manifest })
    expect(await outdated.run(app(['node']), ctx)).toEqual([])
    const [missing] = await lockfileMissing.run(app(['node']), ctx)
    expect(missing?.subject).toBe('package.json')
})

test('the tool the app names decides which record of versions is written', async () => {
    const ctx = world({
        'package.json': JSON.stringify({
            packageManager: 'bun@1.3.0',
            dependencies: { a: '^1.0.0' },
        }),
    })
    const [missing] = await lockfileMissing.run(app(['node']), ctx)
    expect(missing?.recipe).toMatchObject({
        commands: [['bun', 'install']],
        allowedPaths: ['bun.lock', 'package.json'],
    })
})

test('a plan made before the lockfile existed is told apart from a current one', async () => {
    const ctx = world({
        'package.json': '{}',
        'package-lock.json': '{}',
    })
    const planned = (command: string, allowedPaths: string[]) =>
        plannedBeforeLockfile(ctx, '/repo', {
            commands: [[command, 'add', 'a@2.0.0']],
            allowedPaths,
        })
    expect(await planned('bun', ['package.json'])).toBe(true)
    expect(await planned('npm', ['package.json', 'package-lock.json'])).toBe(
        false,
    )
})
