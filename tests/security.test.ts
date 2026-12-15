import { expect, test } from 'bun:test'
import { fakeCtx, realCtx, type FakeCtx } from '../src/core/ctx.ts'
import { openDb } from '../src/core/db.ts'
import type { Detector } from '../src/core/detector.ts'
import { ConfigError } from '../src/core/errors.ts'
import { addApp, type App } from '../src/core/registry.ts'
import { scan } from '../src/core/scan.ts'
import { historySecret, secret } from '../src/detectors/security/gitleaks.ts'
import {
    KEV_URL,
    cvssSeverity,
    epssUrl,
    rank,
    type Feeds,
} from '../src/detectors/security/ranking.ts'
import {
    secretFile,
    sensitiveKind,
} from '../src/detectors/security/secret-file.ts'
import { compareVersions, vuln } from '../src/detectors/security/vuln.ts'
import { workflowRisk } from '../src/detectors/security/workflow-risk.ts'
import { makeRepo } from './kit.ts'

const fixture = (name: string) =>
    Bun.file(`${import.meta.dir}/fixtures/security/${name}`).text()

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

const LS = 'git ls-files -z'
const OSV = 'osv-scanner scan source --format json -L package-lock.json'
const GITLEAKS =
    'gitleaks dir . --report-format json --report-path - --redact --no-banner --exit-code 0'
const GITLEAKS_GIT = GITLEAKS.replace('dir', 'git')
const UNTRACKED = 'git ls-files --others --directory -z'
const ALL_CVES = [
    'CVE-2020-28500',
    'CVE-2021-23337',
    'CVE-2021-44906',
    'CVE-2025-13465',
    'CVE-2026-4800',
]

const names = (...files: string[]) => ({ stdout: files.join('\0') + '\0' })

async function vulnCtx(
    over: { kev?: unknown; exec?: Record<string, never> } = {},
): Promise<FakeCtx> {
    const osv = (await fixture('osv-package-lock.json')).replaceAll(
        '/REPO',
        app.path,
    )
    return fakeCtx({
        exec: {
            [LS]: names('package-lock.json', 'src/a.ts'),
            [OSV]: { code: 1, stdout: osv },
        },
        fetch: {
            [KEV_URL]: {
                json: over.kev ?? JSON.parse(await fixture('kev.json')),
            },
            [epssUrl(ALL_CVES)]: { body: await fixture('epss.json') },
        },
    })
}

const feeds = (over: Partial<Feeds> = {}): Feeds => ({
    kev: new Set(),
    epss: new Map(),
    notes: [],
    ...over,
})

const evidenceOf = (finding: { evidence: unknown } | undefined) =>
    (finding as unknown as { evidence: VulnEvidence }).evidence

type VulnEvidence = {
    severityRules: string[]
    advisories: { id: string; cvss: number; fixed: string | null }[]
}

test('vuln: one finding per vulnerable package with advisories, ranking rules and fix kind', async () => {
    const found = await vuln.run(app, await vulnCtx())
    expect(found.map((f) => [f.subject, f.severity, f.fix])).toEqual([
        ['npm:lodash@package-lock.json', 'critical', 'deterministic'],
        ['npm:minimist@package-lock.json', 'high', 'deterministic'],
    ])
    const lodash = evidenceOf(found[0])
    expect(
        lodash.advisories.map((a) => [a.id, a.cvss, a.fixed]),
    ).toContainEqual(['GHSA-r5fr-rjxr-66jc', 8.1, expect.any(String)])
    expect(lodash.severityRules).toEqual([
        'highest CVSS 8.1: high',
        'EPSS 0.1 or more (CVE-2021-23337): raised one step to critical',
    ])
    expect(evidenceOf(found[1]).severityRules).toEqual([
        'highest CVSS 9.8: critical',
        'dev-only dependency: lowered one step to high',
    ])
})

test('ranking: CVSS bands, KEV, EPSS, dev-only, each rule on its own', () => {
    const base = { scores: [5.0], cves: ['CVE-1'], dev: false, feeds: feeds() }
    expect(cvssSeverity(9)).toBe('critical')
    expect(cvssSeverity(7)).toBe('high')
    expect(cvssSeverity(4)).toBe('medium')
    expect(cvssSeverity(0.1)).toBe('low')
    expect(cvssSeverity(null)).toBe('medium')
    expect(rank({ ...base, scores: [3.1, 7.4, 5] }).severity).toBe('high')
    expect(
        rank({ ...base, feeds: feeds({ kev: new Set(['CVE-1']) }) }),
    ).toEqual({
        severity: 'critical',
        rules: ['highest CVSS 5: medium', 'in CISA KEV (CVE-1): critical'],
    })
    expect(
        rank({
            ...base,
            feeds: feeds({ epss: new Map([['CVE-1', 0.1]]) }),
        }).severity,
    ).toBe('high')
    expect(
        rank({
            ...base,
            feeds: feeds({ epss: new Map([['CVE-1', 0.099]]) }),
        }).severity,
    ).toBe('medium')
    expect(
        rank({
            ...base,
            scores: [9.9],
            feeds: feeds({ epss: new Map([['CVE-1', 0.9]]) }),
        }).severity,
    ).toBe('critical')
    expect(rank({ ...base, dev: true }).severity).toBe('low')
    expect(
        rank({
            ...base,
            dev: true,
            feeds: feeds({ kev: new Set(['CVE-1']) }),
        }).severity,
    ).toBe('high')
})

test('vuln: a failing feed keeps the CVSS severity and says so in the evidence', async () => {
    const ctx = await vulnCtx()
    const found = await vuln.run(app, {
        ...ctx,
        fetch: async () => {
            throw new Error('offline')
        },
    })
    expect(found.map((f) => f.severity)).toEqual(['high', 'high'])
    const rules = evidenceOf(found[0]).severityRules
    expect(rules).toContain('KEV feed unavailable: offline')
    expect(rules).toContain('EPSS feed unavailable: offline')
})

test('vuln: KEV marks the package critical and feeds are cached for 24 hours', async () => {
    const ctx = await vulnCtx({
        kev: { vulnerabilities: [{ cveID: 'CVE-2020-28500' }] },
    })
    const found = await vuln.run(app, ctx)
    expect(found[0]?.severity).toBe('critical')
    expect(evidenceOf(found[0]).severityRules).toContain(
        'in CISA KEV (CVE-2020-28500): critical',
    )
    const fetched = () => ctx.calls.filter((c) => c.kind === 'fetch').length
    expect(fetched()).toBe(2)
    await vuln.run(app, ctx)
    expect(fetched()).toBe(2)
    ctx.advance(25 * 60 * 60 * 1000)
    await vuln.run(app, ctx)
    expect(fetched()).toBe(4)
})

test('vuln: fix is agent for a major bump and manual when no release fixes it', async () => {
    const osv = JSON.parse(await fixture('osv-package-lock.json'))
    const [lodash, minimist] = osv.results[0].packages
    for (const v of lodash.vulnerabilities)
        for (const a of v.affected)
            for (const r of a.ranges)
                r.events = [{ introduced: '0' }, { fixed: '5.0.0' }]
    for (const v of minimist.vulnerabilities)
        for (const a of v.affected)
            for (const r of a.ranges) r.events = [{ introduced: '0' }]
    osv.results[0].source.path = `${app.path}/package-lock.json`
    const ctx = await vulnCtx()
    const found = await vuln.run(app, {
        ...ctx,
        exec: async (cmd, args) =>
            `${cmd} ${args.join(' ')}` === OSV ?
                {
                    code: 1,
                    stdout: JSON.stringify(osv),
                    stderr: '',
                    timedOut: false,
                }
            :   ctx.exec(cmd, args),
    })
    expect(found.map((f) => f.fix)).toEqual(['agent', 'manual'])
})

test('vuln: only lockfiles git tracks are scanned, and none means no call', async () => {
    const ctx = fakeCtx({
        exec: { [LS]: names('src/a.ts', 'node_modules/x/package-lock.json') },
    })
    expect(await vuln.run(app, ctx)).toEqual([])
    expect(ctx.calls.filter((c) => c.kind === 'exec')).toHaveLength(1)
})

test('vuln: the allow list removes a lockfile', async () => {
    const ctx = await vulnCtx()
    ctx.files['/repo/.maintain.toml'] =
        '[security]\nallow = ["package-lock.json"]\n'
    expect(await vuln.run(app, ctx)).toEqual([])
})

test('version compare reads numeric segments', () => {
    expect(compareVersions('4.17.21', '4.17.9')).toBeGreaterThan(0)
    expect(compareVersions('v1.2.0', '1.2')).toBe(0)
    expect(compareVersions('0.9.9', '1.0.0')).toBeLessThan(0)
})

async function scanned(detector: Detector, ctx: FakeCtx) {
    const repo = makeRepo({ files: { 'package.json': '{}' } })
    const db = openDb(':memory:')
    const { app: real } = await addApp(db, realCtx(), repo.path)
    const run = () => scan(db, ctx, [real], { detectors: [detector] })
    return { db, run, cleanup: repo.cleanup }
}

const snapshot = (db: ReturnType<typeof openDb>) => ({
    findings: db.query('SELECT * FROM findings ORDER BY id').all(),
    events: db.query('SELECT * FROM events ORDER BY id').all(),
})

test('vuln: two scans give identical findings and no new events', async () => {
    const ctx = await vulnCtx()
    const { db, run, cleanup } = await scanned(vuln, ctx)
    await run()
    const first = snapshot(db)
    expect(first.findings).toHaveLength(2)
    await run()
    expect(snapshot(db)).toEqual(first)
    cleanup()
})

test('vuln: a missing binary, a crash or a bad output is a failed run that resolves nothing', async () => {
    const good = await vulnCtx()
    const { db, run, cleanup } = await scanned(vuln, good)
    await run()
    const before = snapshot(db)

    const broken = [
        async () => {
            throw new Error('Executable not found in $PATH: "osv-scanner"')
        },
        async () => ({
            code: 127,
            stdout: '',
            stderr: 'boom',
            timedOut: false,
        }),
        async () => ({
            code: 1,
            stdout: 'not json',
            stderr: '',
            timedOut: false,
        }),
    ]
    for (const exec of broken) {
        const ctx = await vulnCtx()
        const failing: FakeCtx = {
            ...ctx,
            exec: (cmd, args, opts) =>
                cmd === 'osv-scanner' ? exec() : ctx.exec(cmd, args, opts),
        }
        const second = await scanned(vuln, failing)
        const runs = await second.run()
        expect(runs[0]?.ok).toBe(false)
        expect(runs[0]?.error).toMatch(/osv-scanner/)
        second.cleanup()
    }

    const ctx = await vulnCtx()
    const failing = {
        ...ctx,
        exec: async (cmd: string, args: readonly string[]) =>
            cmd === 'osv-scanner' ?
                { code: 2, stdout: '', stderr: 'down', timedOut: false }
            :   ctx.exec(cmd, args),
    }
    const runs = await scan(db, failing as FakeCtx, apps(db), {
        detectors: [vuln],
    })
    expect(runs[0]?.ok).toBe(false)
    expect(runs[0]?.error).toContain('osv-scanner failed (exit 2)')
    expect(snapshot(db).findings).toEqual(before.findings)
    cleanup()
})

function apps(db: ReturnType<typeof openDb>): App[] {
    return db
        .query<{ id: string; path: string }, []>('SELECT id, path FROM apps')
        .all()
        .map((row) => ({ ...app, ...row }))
}

async function gitleaksCtx(extra: Record<string, string> = {}) {
    const report = await fixture('gitleaks-dir.json')
    return fakeCtx({
        files: extra,
        exec: {
            [LS]: names(),
            [UNTRACKED]: names('node_modules/', '.env'),
            [GITLEAKS]: { stdout: report },
            [GITLEAKS_GIT]: {
                stdout: JSON.stringify([
                    {
                        RuleID: 'github-pat',
                        File: 'src/a.ts',
                        StartLine: 1,
                        Commit: 'fb6d017c1cc4e7a7802b7c08d35eff63ce6ba519',
                        Date: '2026-12-15T07:45:19Z',
                        Secret: 'REDACTED',
                    },
                ]),
            },
        },
    })
}

test('secret: one finding per file and rule, redacted, high, manual', async () => {
    const found = await secret.run(app, await gitleaksCtx())
    expect(found.map((f) => [f.subject, f.severity, f.fix])).toEqual([
        ['tests/fixtures/k.ts:github-pat', 'high', 'manual'],
        ['src/a.ts:github-pat', 'high', 'manual'],
    ])
    expect(found[0]?.evidence).toMatchObject({
        rule: 'github-pat',
        file: 'tests/fixtures/k.ts',
        lines: [1],
        preview: '[redacted]',
    })
    expect(JSON.stringify(found)).not.toContain('ghp_')
})

test('secret: gitleaks never reads env files or untracked paths, and the allow list drops fixtures', async () => {
    const ctx = await gitleaksCtx({
        '/repo/.maintain.toml': '[security]\nallow = ["tests/fixtures/**"]\n',
    })
    const found = await secret.run(app, ctx)
    expect(found.map((f) => f.subject)).toEqual(['src/a.ts:github-pat'])
    const call = ctx.calls.find(
        (c) => c.kind === 'exec' && c.cmd === 'gitleaks',
    )
    const toml = (call as { opts: { env: Record<string, string> } }).opts.env
        .GITLEAKS_CONFIG_TOML
    expect(toml).toContain('useDefault = true')
    expect(toml).toContain(String.raw`(^|/)\.env(\.[^/]*)?$`)
    expect(toml).toContain("'''^node_modules/'''")
})

test('secret: a gitleaks crash or missing binary fails the run and keeps the findings', async () => {
    const ctx = await gitleaksCtx()
    const { db, run, cleanup } = await scanned(secret, ctx)
    await run()
    const before = snapshot(db)
    expect(before.findings).toHaveLength(2)
    const failing: FakeCtx = {
        ...ctx,
        exec: async (cmd, args, opts) =>
            cmd === 'gitleaks' ?
                { code: 2, stdout: '', stderr: 'bad config', timedOut: false }
            :   ctx.exec(cmd, args, opts),
    }
    const runs = await scan(db, failing, apps(db), { detectors: [secret] })
    expect(runs[0]?.ok).toBe(false)
    expect(runs[0]?.error).toContain('gitleaks failed (exit 2)')
    expect(snapshot(db)).toEqual(before)
    const missing: FakeCtx = {
        ...ctx,
        exec: async (cmd, args, opts) => {
            if (cmd === 'gitleaks') throw new Error('not found')
            return ctx.exec(cmd, args, opts)
        },
    }
    const gone = await scan(db, missing, apps(db), { detectors: [secret] })
    expect(gone[0]?.error).toContain('install it or enter the nix dev shell')
    cleanup()
})

test('secret: an empty report is no finding, and two scans are identical', async () => {
    const ctx = await gitleaksCtx()
    expect(
        await secret.run(app, {
            ...ctx,
            exec: async (cmd, args, opts) =>
                cmd === 'gitleaks' ?
                    { code: 0, stdout: '[]', stderr: '', timedOut: false }
                :   ctx.exec(cmd, args, opts),
        }),
    ).toEqual([])
    const { db, run, cleanup } = await scanned(secret, ctx)
    await run()
    const first = snapshot(db)
    await run()
    expect(snapshot(db)).toEqual(first)
    cleanup()
})

test('history-secret: opt-in per app, marks the leak as needing rotation', async () => {
    expect(await historySecret.run(app, await gitleaksCtx())).toEqual([])
    const ctx = await gitleaksCtx({
        '/repo/.maintain.toml': '[security]\nhistory = true\n',
    })
    const found = await historySecret.run(app, ctx)
    expect(found).toHaveLength(1)
    expect(found[0]).toMatchObject({
        kind: 'history-secret',
        subject: 'src/a.ts:github-pat',
        severity: 'high',
        fix: 'manual',
        evidence: {
            needsRotation: true,
            commits: [{ commit: 'fb6d017c', line: 1 }],
        },
    })
})

test('secret-file: names only, never templates, the allow list applies', async () => {
    for (const name of [
        '.env',
        'api/.env.production',
        'k.pem',
        'a/server.key',
        'id_rsa',
        'id_ed25519',
        'cert.p12',
        'release.keystore',
        'credentials.json',
        'service-account-prod.json',
    ])
        expect(sensitiveKind(name)).not.toBeNull()
    for (const name of [
        '.env.example',
        '.env.sample',
        '.env.template',
        'id_rsa.pub',
        'README.md',
        'environment.ts',
    ])
        expect(sensitiveKind(name)).toBeNull()

    const ctx = fakeCtx({
        files: {
            '/repo/.maintain.toml':
                '[security]\nallow = ["tests/fixtures/**"]\n',
        },
        exec: {
            [LS]: names(
                '.env',
                '.env.example',
                'tests/fixtures/id_rsa',
                'keys/deploy.pem',
            ),
        },
    })
    const found = await secretFile.run(app, ctx)
    expect(found.map((f) => [f.subject, f.severity, f.fix])).toEqual([
        ['.env', 'high', 'manual'],
        ['keys/deploy.pem', 'high', 'manual'],
    ])
    expect(
        ctx.calls.some((c) => c.kind === 'readFile' && c.path.endsWith('.env')),
    ).toBe(false)
})

const workflow = (text: string) =>
    fakeCtx({
        files: { '/repo/.github/workflows/ci.yml': text },
        exec: { [LS]: names('.github/workflows/ci.yml') },
    })

test('workflow-risk: pull_request_target with a checkout of the head', async () => {
    const found = await workflowRisk.run(
        app,
        workflow(`on:
  pull_request_target:
jobs:
  test:
    steps:
      - uses: actions/checkout@v4
        with:
          ref: \${{ github.event.pull_request.head.sha }}
`),
    )
    expect(found.map((f) => [f.subject, f.severity])).toEqual([
        ['.github/workflows/ci.yml:pull-request-target-checkout', 'high'],
    ])
})

test('workflow-risk: pull_request_target without checking out the head is fine', async () => {
    expect(
        await workflowRisk.run(
            app,
            workflow(`on: [pull_request_target]
jobs:
  label:
    steps:
      - uses: actions/checkout@v4
`),
        ),
    ).toEqual([])
})

test('workflow-risk: mutable tags outside actions and github are low, shas and local actions are fine', async () => {
    const found = await workflowRisk.run(
        app,
        workflow(`on: push
jobs:
  build:
    steps:
      - uses: actions/checkout@v4
      - uses: github/codeql-action/init@v3
      - uses: ./local
      - uses: docker://alpine:3
      - uses: oven-sh/setup-bun@v2
      - uses: cachix/install-nix-action@8887e596b4ee1134dae06b98d573bd674693f47c
`),
    )
    expect(found).toHaveLength(1)
    expect(found[0]).toMatchObject({
        subject: '.github/workflows/ci.yml:mutable-action-tag',
        severity: 'low',
        evidence: { items: ['oven-sh/setup-bun@v2'] },
    })
})

test('workflow-risk: write-all and an echoed secret', async () => {
    const found = await workflowRisk.run(
        app,
        workflow(`on: push
permissions: write-all
jobs:
  deploy:
    steps:
      - name: show
        run: echo "token \${{ secrets.TOKEN }}"
      - run: ./deploy.sh
        env:
          TOKEN: \${{ secrets.TOKEN }}
`),
    )
    expect(found.map((f) => f.subject)).toEqual([
        '.github/workflows/ci.yml:write-all-permissions',
        '.github/workflows/ci.yml:echoed-secret',
    ])
})

test('workflow-risk: invalid YAML fails the run', async () => {
    await expect(
        workflowRisk.run(app, workflow('on: [unclosed\n  - x: : :\n')),
    ).rejects.toThrow('ci.yml is not valid YAML')
})

test('an invalid [security] table names the key', async () => {
    const ctx = fakeCtx({
        files: { '/repo/.maintain.toml': '[security]\nallow = "x"\n' },
        exec: { [LS]: names('.env') },
    })
    await expect(secretFile.run(app, ctx)).rejects.toThrow(ConfigError)
    await expect(secretFile.run(app, ctx)).rejects.toThrow('security.allow')
})
