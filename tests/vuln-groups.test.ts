import { expect, test } from 'bun:test'
import { fakeCtx, realCtx, type FakeCtx } from '../src/core/ctx.ts'
import { openDb } from '../src/core/db.ts'
import type { Known } from '../src/core/detector.ts'
import { addApp, type App } from '../src/core/registry.ts'
import { scan } from '../src/core/scan.ts'
import { upsertDetected } from '../src/core/finding.ts'
import { NIX_HASH_STEP } from '../src/detectors/deps/nix-hash.ts'
import {
    cargoManifests,
    parseBun,
    parseCargoLock,
    parseGoMod,
    parseNpmLock,
    parsePnpmLock,
    parseUvLock,
    reachability,
} from '../src/detectors/security/graph.ts'
import {
    KEV_URL,
    epssUrl,
    rankAdvisory,
    type Feeds,
} from '../src/detectors/security/ranking.ts'
import {
    isNotice,
    limitedPlatform,
    osvFailure,
    updateCommand,
    vuln,
} from '../src/detectors/security/vuln.ts'
import { workflowRisk } from '../src/detectors/security/workflow-risk.ts'
import { makeRepo } from './kit.ts'

const app: App = {
    id: 'demo',
    name: 'demo',
    path: '/repo',
    remote: null,
    defaultBranch: 'main',
    stacks: ['node'],
    tier: 'side',
    policy: {},
    paused: false,
    addedAt: '2026-01-01T00:00:00.000Z',
}

const OSV =
    'osv-scanner scan source --no-call-analysis=all --format json -L :package-lock.json'
const ALL_CVES = [
    'CVE-2020-28500',
    'CVE-2021-23337',
    'CVE-2021-44906',
    'CVE-2025-13465',
    'CVE-2026-4800',
]
const names = (...files: string[]) => ({ stdout: files.join('\0') + '\0' })
const fixture = (name: string) =>
    Bun.file(`${import.meta.dir}/fixtures/security/${name}`).text()

const LOCK = JSON.stringify({
    lockfileVersion: 3,
    packages: {
        '': {
            dependencies: { lodash: '^4.17.20' },
            devDependencies: { mocha: '^10.0.0' },
        },
        'node_modules/lodash': { version: '4.17.20' },
        'node_modules/mocha': {
            version: '10.0.0',
            dev: true,
            dependencies: { minimist: '^1.2.0' },
        },
        'node_modules/minimist': { version: '1.2.5', dev: true },
    },
})

async function osvJson(
    edit?: (osv: any) => void,
    root = app.path,
): Promise<string> {
    const osv = JSON.parse(
        (await fixture('osv-package-lock.json')).replaceAll('/REPO', root),
    )
    edit?.(osv)
    return JSON.stringify(osv)
}

async function ctxWith(
    options: {
        osv?: string
        lock?: string
        tracked?: string[]
        files?: Record<string, string>
        root?: string
    } = {},
): Promise<FakeCtx> {
    const root = options.root ?? app.path
    return fakeCtx({
        files: {
            [`${root}/package-lock.json`]: options.lock ?? LOCK,
            ...options.files,
        },
        exec: {
            'git ls-files -z': names(
                ...(options.tracked ?? ['package-lock.json']),
            ),
            [OSV]: {
                code: 1,
                stdout: options.osv ?? (await osvJson(undefined, root)),
            },
        },
        fetch: {
            [KEV_URL]: { json: JSON.parse(await fixture('kev.json')) },
            [epssUrl(ALL_CVES)]: { body: await fixture('epss.json') },
        },
    })
}

type Pkg = {
    name: string
    installed: string
    severity: string
    rule: string
    direct: boolean
    via: string
    path: string[]
    scope: string
    fixedIn: string | null
    notFixableByUpdate: string[]
}
const evidence = (finding: { evidence: unknown } | undefined) =>
    finding?.evidence as {
        packages: Pkg[]
        members: string[]
        class?: string
        severityRule: string
        severityRules: string[]
    }

const feeds = (over: Partial<Feeds> = {}): Feeds => ({
    kev: new Set(),
    epss: new Map(),
    notes: [],
    ...over,
})

test('one finding per lockfile, listing each package with its path and scope', async () => {
    const found = await vuln.run(app, await ctxWith())
    expect(found.map((f) => [f.kind, f.subject, f.fix])).toEqual([
        ['vuln', 'package-lock.json', 'deterministic'],
    ])
    expect(found[0]?.title).toBe('Close security holes in 2 building blocks')
    const [lodash, minimist] = evidence(found[0]).packages as [Pkg, Pkg]
    expect(lodash).toMatchObject({
        name: 'lodash',
        installed: '4.17.20',
        direct: true,
        scope: 'production',
        path: ['lodash'],
    })
    expect(minimist).toMatchObject({
        name: 'minimist',
        direct: false,
        via: 'mocha',
        path: ['mocha', 'minimist'],
        scope: 'development',
    })
    expect(found[0]?.replaces).toEqual({
        kind: 'vuln',
        subjectSuffix: '@package-lock.json',
    })
})

test('a development-only package never ends high or critical, and the rule is named', async () => {
    const found = await vuln.run(app, await ctxWith())
    const minimist = evidence(found[0]).packages.find(
        (p) => p.name === 'minimist',
    ) as Pkg
    expect(minimist.severity).toBe('medium')
    expect(minimist.rule).toBe('dev-only')
    expect(found[0]?.severity).toBe('critical')
    expect(evidence(found[0]).severityRule).toBe('epss')
})

test('rules: platform, build-tool denial of service, notices, KEV and EPSS', () => {
    const base = {
        scores: [9.2],
        cves: ['CVE-1'],
        summary: 'Command injection',
        notice: false,
        platform: null,
        dev: false,
        feeds: feeds(),
    }
    expect(rankAdvisory(base)).toMatchObject({
        severity: 'critical',
        decidedBy: 'cvss',
    })
    expect(rankAdvisory({ ...base, platform: 'windows' })).toMatchObject({
        severity: 'medium',
        decidedBy: 'other-platform',
    })
    const dos = {
        ...base,
        scores: [7.5],
        summary: 'Regular expression denial of service',
        dev: true,
    }
    const lowered = rankAdvisory(dos)
    expect(lowered.severity).toBe('low')
    expect(lowered.rules.map((r) => r.split(':')[0])).toContain(
        'build-tool-dos',
    )
    expect(rankAdvisory({ ...dos, dev: false }).severity).toBe('high')
    expect(
        rankAdvisory({ ...base, notice: true, scores: [null] }),
    ).toMatchObject({ severity: 'info', decidedBy: 'notice' })
    const kev = rankAdvisory({
        ...base,
        scores: [5],
        dev: true,
        feeds: feeds({ kev: new Set(['CVE-1']) }),
    })
    expect(kev.severity).toBe('medium')
    expect(kev.rules.map((r) => r.split(':')[0])).toEqual([
        'cvss',
        'kev',
        'dev-only',
    ])
    expect(
        rankAdvisory({
            ...base,
            scores: [5],
            feeds: feeds({ epss: new Map([['CVE-1', 0.2]]) }),
        }).severity,
    ).toBe('high')
})

test('platform and notice detection read the advisory', () => {
    expect(
        limitedPlatform({
            id: 'GHSA-1',
            summary:
                'cross-spawn: Command injection on Windows when spawning batch files',
        }),
    ).toBe('windows')
    expect(
        limitedPlatform({
            id: 'GHSA-2',
            summary: 'Command injection on Windows and Linux',
        }),
    ).toBeNull()
    expect(
        limitedPlatform({
            id: 'GHSA-4',
            summary: 'node-tar: SymbolicLink escape on non-Windows hosts',
        }),
    ).toBeNull()
    expect(
        limitedPlatform({
            id: 'GHSA-5',
            summary: 'Newline injection enables forgery (RCE on Windows)',
        }),
    ).toBeNull()
    expect(
        limitedPlatform({
            id: 'RUSTSEC-1',
            affected: [
                { ecosystem_specific: { affects: { os: ['windows'] } } },
            ],
        }),
    ).toBe('windows')
    expect(
        isNotice(
            {
                id: 'RUSTSEC-2',
                database_specific: { informational: 'unmaintained' },
            },
            null,
        ),
    ).toBe(true)
    expect(isNotice({ id: 'GHSA-3', summary: 'Prototype pollution' }, 7)).toBe(
        false,
    )
})

test('a lockfile that holds only unmaintained notices is reported as info', async () => {
    const osv = await osvJson((o) => {
        const [, minimist] = o.results[0].packages
        minimist.vulnerabilities[0].database_specific = {
            informational: 'unmaintained',
        }
        o.results[0].packages = [minimist]
    })
    const found = await vuln.run(app, await ctxWith({ osv }))
    expect(found[0]).toMatchObject({
        severity: 'info',
        title: 'minimist is no longer looked after by its authors',
        fix: 'manual',
    })
})

test('the recipe bumps direct packages to the smallest fix in their major and refreshes transitive ones', async () => {
    const found = await vuln.run(app, await ctxWith())
    expect(found[0]?.recipe?.commands).toEqual([
        ['npm', 'install', 'lodash@4.18.0'],
        ['npm', 'update', 'minimist'],
    ])
    expect(evidence(found[0]).class).toBe('minor')
    expect(found[0]?.recipe?.allowedPaths).toContain('package-lock.json')
    expect(found[0]?.recipe?.network).toBe(true)
})

test('a transitive package its parent pins stays out of the recipe and becomes a second finding', async () => {
    const lock = JSON.stringify({
        lockfileVersion: 3,
        packages: {
            '': { dependencies: { lodash: '^4.17.20', mocha: '^10.0.0' } },
            'node_modules/lodash': { version: '4.17.20' },
            'node_modules/mocha': {
                version: '10.0.0',
                dependencies: { minimist: '1.2.5' },
            },
            'node_modules/minimist': { version: '1.2.5' },
        },
    })
    const found = await vuln.run(app, await ctxWith({ lock }))
    expect(found.map((f) => [f.kind, f.fix])).toEqual([
        ['vuln', 'deterministic'],
        ['vuln-major', 'agent'],
    ])
    expect(found[0]?.recipe?.commands).toEqual([
        ['npm', 'install', 'lodash@4.18.0'],
    ])
    expect(found[1]?.title).toContain('minimist')
    expect(evidence(found[1]).packages[0]).toMatchObject({
        name: 'minimist',
        notFixableByUpdate: ['GHSA-xvch-5gv4-984h'],
    })
})

test('a fix in another major version is not fixable by an update', async () => {
    const osv = await osvJson((o) => {
        for (const v of o.results[0].packages[0].vulnerabilities)
            for (const a of v.affected)
                for (const r of a.ranges)
                    r.events = [{ introduced: '0' }, { fixed: '5.0.0' }]
    })
    const found = await vuln.run(app, await ctxWith({ osv }))
    expect(found.map((f) => f.kind)).toEqual(['vuln', 'vuln-major'])
    expect(evidence(found[0]).packages.map((p) => p.name)).toEqual(['minimist'])
    expect(found[1]).toMatchObject({
        subject: 'lodash@package-lock.json',
        title: 'Closing the security hole in lodash takes a bigger change',
    })
    expect(found[1]?.detail).toStartWith(
        'Someone could use it against you, and closing it changes more than usual.',
    )
    expect(evidence(found[1]).packages.map((p) => p.name)).toEqual(['lodash'])
})

test('a flake that pins a dependency hash adds the shared refresh step', async () => {
    const ctx = await ctxWith({
        tracked: ['package-lock.json', 'nix/package.nix'],
        files: {
            '/repo/nix/package.nix':
                'outputHash = "sha256-16Wo9T5z253ly0PVqfLCedOEzeuW636O27ic5UKphx4=";',
        },
    })
    const found = await vuln.run(app, ctx)
    expect(found[0]?.recipe?.commands.at(-1)).toEqual([
        NIX_HASH_STEP,
        'nix/package.nix',
    ])
    expect(found[0]?.recipe?.allowedPaths).toContain('nix/package.nix')
})

test('osv failure messages start with their cause', () => {
    expect(
        osvFailure(
            127,
            'Scanned /repo/go.mod file and found 3 packages\n1 inodes visited, 1 Extract calls\nError: cannot reach api.osv.dev: dial tcp: lookup failed',
        ),
    ).toBe(
        'Error: cannot reach api.osv.dev: dial tcp: lookup failed (osv-scanner exit 127)',
    )
})

const snapshot = (db: ReturnType<typeof openDb>) => ({
    findings: db.query('SELECT * FROM findings ORDER BY id').all(),
    events: db.query('SELECT * FROM events ORDER BY id').all(),
})

test('migration resolves per-package findings into the group, and two scans change nothing', async () => {
    const repo = makeRepo({ files: { 'package.json': '{}' } })
    const db = openDb(':memory:')
    const { app: real } = await addApp(db, realCtx(), repo.path)
    const old = upsertDetected(
        db,
        real.id,
        'security',
        'security/vuln',
        {
            kind: 'vuln',
            subject: 'npm:lodash@package-lock.json',
            severity: 'high',
            title: 'lodash 4.17.20 has 4 known vulnerabilities',
            detail: '',
            evidence: {},
            fix: 'deterministic',
        },
        new Date('2026-12-01T00:00:00Z'),
    )
    const ctx = await ctxWith({ root: real.path })
    const detectors = [vuln]
    await scan(db, ctx, [real], { detectors })
    const row = db
        .query<{ state: string }, [string]>(
            'SELECT state FROM findings WHERE id = ?',
        )
        .get(old.id)
    expect(row?.state).toBe('resolved')
    const event = db
        .query<{ action: string; detail: string }, [string]>(
            "SELECT action, detail FROM events WHERE finding_id = ? AND action = 'grouped'",
        )
        .get(old.id)
    expect(JSON.parse(event?.detail ?? '{}').reason).toContain(
        'Close security holes in 2 building blocks',
    )
    const first = snapshot(db)
    await scan(db, ctx, [real], { detectors })
    expect(snapshot(db)).toEqual(first)
    repo.cleanup()
})

test('when the set of packages changes the group says what entered and left, and stays silent otherwise', async () => {
    const repo = makeRepo({ files: { 'package.json': '{}' } })
    const db = openDb(':memory:')
    const { app: real } = await addApp(db, realCtx(), repo.path)
    const detectors = [vuln]
    await scan(db, await ctxWith({ root: real.path }), [real], { detectors })
    const count = () =>
        db
            .query<{ n: number }, []>(
                "SELECT count(*) AS n FROM events WHERE action = 'members_changed'",
            )
            .get()?.n
    expect(count()).toBe(0)
    const osv = await osvJson((o) => {
        o.results[0].packages = [o.results[0].packages[0]]
    }, real.path)
    await scan(db, await ctxWith({ osv, root: real.path }), [real], {
        detectors,
    })
    expect(count()).toBe(1)
    const event = db
        .query<{ detail: string }, []>(
            "SELECT detail FROM events WHERE action = 'members_changed'",
        )
        .get()
    expect(JSON.parse(event?.detail ?? '{}').text).toBe(
        'no longer lists minimist 1.2.5',
    )
    await scan(db, await ctxWith({ osv, root: real.path }), [real], {
        detectors,
    })
    expect(count()).toBe(1)
    repo.cleanup()
})

test('bun.lock: nested copies resolve to their own parent, dev roots are development', () => {
    const lock = `{
  "lockfileVersion": 1,
  "workspaces": { "": { "name": "x", "dependencies": { "astro": "^7.4.0" }, "devDependencies": { "vitest": "^3.0.0" } } },
  "packages": {
    "astro": ["astro@7.4.1", "", { "dependencies": { "vite": "^7.0.0" } }, "h"],
    "vite": ["vite@7.1.0", "", {}, "h"],
    "vitest": ["vitest@3.0.1", "", { "dependencies": { "vite": "^6.0.0" } }, "h"],
    "vitest/vite": ["vite@6.2.0", "", {}, "h"]
  }
}`
    const reach = reachability(parseBun(lock))
    expect(reach('astro', '7.4.1')).toMatchObject({
        direct: true,
        runtime: true,
    })
    expect(reach('vite', '7.1.0')).toMatchObject({
        direct: false,
        runtime: true,
        via: 'astro',
        ranges: ['^7.0.0'],
    })
    expect(reach('vite', '6.2.0')).toMatchObject({
        runtime: false,
        path: ['vitest', 'vite'],
    })
})

test('cargo, go, uv and pnpm lockfiles give runtime, dev and path', () => {
    const cargo = parseCargoLock(
        `[[package]]
name = "app"
version = "0.1.0"
dependencies = ["serde", "tempfile"]
[[package]]
name = "serde"
version = "1.0.1"
source = "registry+x"
dependencies = ["itoa"]
[[package]]
name = "itoa"
version = "1.0.0"
source = "registry+x"
[[package]]
name = "tempfile"
version = "3.0.0"
source = "registry+x"
`,
        cargoManifests([
            '[dependencies]\nserde = "1"\n[dev-dependencies]\ntempfile = "3"\n',
        ]),
    )
    const rust = reachability(cargo)
    expect(rust('itoa', '1.0.0')).toMatchObject({
        direct: false,
        runtime: true,
        path: ['serde', 'itoa'],
    })
    expect(rust('tempfile', '3.0.0')).toMatchObject({
        runtime: false,
        direct: true,
    })

    const go = reachability(
        parseGoMod(
            'module x\n\nrequire (\n\tgithub.com/a/b v1.2.3\n\tgithub.com/c/d v0.1.0 // indirect\n)\n',
        ),
    )
    expect(go('github.com/a/b', '1.2.3')).toMatchObject({
        direct: true,
        runtime: true,
    })
    expect(go('github.com/c/d', '0.1.0')).toMatchObject({
        direct: false,
        runtime: true,
    })

    const uv = reachability(
        parseUvLock(`[[package]]
name = "app"
version = "0.1.0"
source = { virtual = "." }
dependencies = [{ name = "requests" }]
[package.dev-dependencies]
dev = [{ name = "pytest" }]
[[package]]
name = "requests"
version = "2.0.0"
dependencies = [{ name = "urllib3" }]
[[package]]
name = "urllib3"
version = "1.0.0"
[[package]]
name = "pytest"
version = "8.0.0"
`),
    )
    expect(uv('urllib3', '1.0.0')).toMatchObject({
        direct: false,
        path: ['requests', 'urllib3'],
    })
    expect(uv('pytest', '8.0.0')).toMatchObject({ runtime: false })

    const pnpm = reachability(
        parsePnpmLock(`lockfileVersion: '9.0'
importers:
  .:
    dependencies:
      a:
        specifier: ^1.0.0
        version: 1.0.0
    devDependencies:
      b:
        specifier: ^2.0.0
        version: 2.0.0
snapshots:
  a@1.0.0:
    dependencies:
      c: 3.0.0
  b@2.0.0: {}
  c@3.0.0: {}
`),
    )
    expect(pnpm('c', '3.0.0')).toMatchObject({
        path: ['a', 'c'],
        runtime: true,
    })
    expect(pnpm('b', '2.0.0')).toMatchObject({ runtime: false })

    const npm = reachability(parseNpmLock(LOCK))
    expect(npm('minimist', '1.2.5')).toMatchObject({
        runtime: false,
        via: 'mocha',
    })
})

test('workflow risks are one finding per app, and old per-file findings are resolved into it', async () => {
    const repo = makeRepo({ files: { 'package.json': '{}' } })
    const db = openDb(':memory:')
    const { app: real } = await addApp(db, realCtx(), repo.path)
    const old = upsertDetected(
        db,
        real.id,
        'security',
        'security/workflow-risk',
        {
            kind: 'workflow-risk',
            subject: '.github/workflows/ci.yml:mutable-action-tag',
            severity: 'low',
            title: '.github/workflows/ci.yml: mutable-action-tag',
            detail: '',
            evidence: {},
            fix: 'manual',
        },
        new Date('2026-12-01T00:00:00Z'),
    )
    const ctx = fakeCtx({
        files: {
            [`${real.path}/.github/workflows/ci.yml`]:
                'on: push\njobs:\n  a:\n    steps:\n      - uses: oven-sh/setup-bun@v2\n',
            [`${real.path}/.github/workflows/deploy.yml`]:
                'on: push\npermissions: write-all\njobs: {}\n',
        },
        exec: {
            'git ls-files -z': names(
                '.github/workflows/ci.yml',
                '.github/workflows/deploy.yml',
            ),
        },
    })
    const detectors = [workflowRisk]
    await scan(db, ctx, [real], { detectors })
    const rows = db
        .query<{ state: string; title: string }, []>(
            'SELECT state, title FROM findings ORDER BY title',
        )
        .all()
    expect(rows.map((r) => [r.state, r.title])).toEqual([
        ['resolved', '.github/workflows/ci.yml: mutable-action-tag'],
        [
            'open',
            'Outside tools that publish your app could change without notice',
        ],
        [
            'open',
            'The steps that check and publish your app have a security weakness',
        ],
    ])
    expect(
        db
            .query<{ n: number }, [string]>(
                "SELECT count(*) AS n FROM events WHERE finding_id = ? AND action = 'grouped'",
            )
            .get(old.id)?.n,
    ).toBe(1)
    const first = snapshot(db)
    await scan(db, ctx, [real], { detectors })
    expect(snapshot(db)).toEqual(first)
    repo.cleanup()
})

test('detectors learn which packages an open vulnerability finding covers', async () => {
    const repo = makeRepo({ files: { 'package.json': '{}' } })
    const db = openDb(':memory:')
    const { app: real } = await addApp(db, realCtx(), repo.path)
    upsertDetected(
        db,
        real.id,
        'security',
        'security/vuln',
        {
            kind: 'vuln',
            subject: 'bun.lock',
            severity: 'high',
            title: '1 vulnerable package: astro',
            detail: '',
            evidence: { packages: [{ name: 'astro', installed: '7.4.0' }] },
            fix: 'deterministic',
        },
        new Date('2026-12-01T00:00:00Z'),
    )
    const seen: (string | null)[] = []
    const probe = {
        id: 'deps/probe',
        watcher: 'deps' as const,
        title: 'probe',
        applies: () => true,
        async run(_app: App, _ctx: unknown, known?: Known) {
            seen.push(
                known?.vulnerable('astro', '7.4.0') ?? null,
                known?.vulnerable('astro', '7.4.1') ?? null,
            )
            return []
        },
    }
    await scan(db, fakeCtx(), [real], { detectors: [probe] })
    expect(seen).toEqual(['bun.lock', null])
    repo.cleanup()
})

test('a package installed at two versions is updated once, by its highest fix', () => {
    expect(
        updateCommand(
            'bun',
            'bun.lock',
            [],
            [
                { name: 'nanoid', installed: '3.3.7', to: '3.3.8' },
                { name: 'nanoid', installed: '5.0.1', to: '5.0.9' },
                { name: 'tar', installed: '7.5.16', to: '7.5.24' },
            ],
        ),
    ).toEqual([['bun', 'update', 'nanoid', 'tar']])
})
