import { expect, test } from 'bun:test'
import { evidenceRows } from '../src/core/evidence.ts'
import type { FindingSummary, Json } from '../src/api/types.ts'
import { evidenceView } from '../ui/src/lib/words.ts'
import { cli, makeHome, seed } from './kit.ts'

const pull = {
    number: 7,
    title: 'Bump x',
    author: 'bot',
    url: 'https://example.com/pull/7',
    ageDays: 40,
    idleDays: 30,
    checks: 'failing',
    failingChecks: ['build'],
    mergeable: true,
}
const secret = {
    rule: 'generic-api-key',
    description: 'Generic API Key',
    file: 'src/a.ts',
    fixture: false,
    allowLine: 'allow = ["src/a.ts"]',
    lines: [3, 9],
    preview: '[redacted]',
}
const pkg = {
    name: 'left-pad',
    group: 'dependencies',
    current: '1.0.0',
    wanted: '1.0.1',
    latest: '1.3.0',
    target: '1.0.1',
    targetReleased: '2026-01-01',
    coveredBy: null,
}

const EVIDENCE: Record<string, Json> = {
    'ci/bot-pr': pull,
    'ci/deprecated-runtime': {
        class: 'deprecated-runtime',
        workflow: '.github/workflows/ci.yml',
        runId: 5,
        url: 'https://example.com/run/5',
        messages: ['Node 16 is deprecated'],
    },
    'ci/flaky': { workflow: 'ci.yml', runs: 10, pairs: 3 },
    'ci/missing': {
        testCount: 4,
        testFiles: ['a.test.ts'],
        template: 'bun',
        commands: ['bun test'],
        leftOut: [],
    },
    'ci/not-running': {
        workflows: ['ci.yml'],
        reason: 'no-remote',
    },
    'ci/red': {
        workflow: 'ci',
        path: '.github/workflows/ci.yml',
        class: 'test',
        runId: 1,
        url: 'https://example.com/run/1',
        failedJobs: [{ name: 'test', steps: ['bun test'] }],
        headCommit: { sha: 'abc', title: 'x' },
        since: '2026-01-01T00:00:00Z',
        log: 'line one\nline two',
    },
    'ci/silent': {
        workflows: ['ci.yml'],
        commits: 4,
        windowDays: 30,
        lastRun: null,
    },
    'ci/stale-pr': pull,
    'ci/update-branch-red': {
        branch: 'update',
        workflows: [
            {
                workflow: 'ci',
                path: 'ci.yml',
                failedSince: '2026-01-01',
                runs: [
                    { id: 1, url: 'u', createdAt: 'x', conclusion: 'failure' },
                ],
            },
        ],
    },
    'deps/flake-input-stale': {
        lockfile: 'flake.lock',
        input: 'nixpkgs',
        rev: 'abc',
        lastModified: '2025-01-01T00:00:00Z',
        ageDays: 200,
        url: 'github:NixOS/nixpkgs',
        alsoOld: ['home-manager'],
    },
    'deps/lockfile-drift': { manifest: 'package.json', expected: 'bun.lock' },
    'deps/lockfile-missing': {
        manifest: 'package.json',
        lockfile: 'bun.lock',
        missing: ['a'],
        changed: [],
    },
    'deps/outdated': {
        manifest: 'package.json',
        ecosystem: 'npm',
        class: 'minor',
        packages: [pkg],
        waiting: [],
    },
    'deps/runtime-eol': {
        file: '.nvmrc',
        runtime: 'node',
        pinned: '16',
        cycle: '16',
        eol: '2023-09-11',
        tableTakenOn: '2026-01-01',
    },
    'hygiene/dirty': {
        count: 2,
        oldestFile: 'a.ts',
        oldest: '2026-01-01T00:00:00Z',
        files: ['a.ts', 'b.ts'],
    },
    'hygiene/large-file': { path: 'big.bin', bytes: 99999999 },
    'hygiene/no-gitignore': { template: 'node' },
    'hygiene/no-license': { repo: 'acme/shop', private: true },
    'hygiene/no-readme': { root: '/seed/shop' },
    'hygiene/no-remote': { root: '/seed/shop' },
    'hygiene/stale': {
        lastCommit: '2024-01-01T00:00:00Z',
        tier: 'side',
        suggestedTier: 'archived',
    },
    'hygiene/unpushed': { count: 3, oldest: '2026-01-01', head: 'abc' },
    'prod/assets': { url: 'https://example.com/app.js', status: 404 },
    'prod/content': { url: 'https://example.com', missing: 'Sign in' },
    'prod/domain': { host: 'example.com', expires: '2026-02-01', days: 20 },
    'prod/down': { url: 'https://example.com', status: 503, since: 'x' },
    'prod/exposed': { url: 'https://example.com/.env', status: 200 },
    'prod/headers': { url: 'https://example.com', missingHeaders: ['csp'] },
    'prod/tls': {
        host: 'example.com',
        validTo: '2026-02-01T00:00:00Z',
        days: 20,
        hostnameOk: true,
        authorized: true,
    },
    'prod/version': { expected: '1.2.0', found: '1.1.0' },
    'security/history-secret': {
        rule: 'aws',
        file: 'a.env',
        needsRotation: true,
        commits: [{ commit: 'abc', line: 2, date: 'x' }],
    },
    'security/secret': secret,
    'security/secret-file': {
        file: '.env',
        reason: 'env-file',
        fixture: false,
    },
    'security/vuln': {
        lockfile: 'bun.lock',
        packageManager: 'bun',
        severityRule: 'cvss',
        severityRules: ['cvss 9.8'],
        members: ['x'],
        packages: [
            {
                name: 'x',
                installed: '1.0.0',
                severity: 'high',
                rule: 'cvss',
                scope: 'production',
                direct: true,
                fixedIn: '1.0.1',
                advisories: [
                    {
                        id: 'GHSA-1',
                        aliases: ['CVE-1'],
                        summary: 'bad',
                        cvss: 7.5,
                        fixed: '1.0.1',
                        severity: 'high',
                        rule: 'cvss',
                    },
                ],
            },
        ],
        scopes: { production: 1 },
    },
    'security/workflow-risk': {
        members: ['ci.yml: mutable-action-tag'],
        workflows: [
            {
                path: 'ci.yml',
                rules: [
                    {
                        rule: 'mutable-action-tag',
                        severity: 'low',
                        message: 'm',
                        items: ['actions/checkout@v4'],
                    },
                ],
            },
        ],
    },
    'future/unknown-kind': {
        someNewKey: { deeply: { nested: [1, 2, { a: 'b' }] } },
        list: [1, 2, 3],
        flag: true,
        nothing: null,
    },
}

const finding = (detector: string, evidence: Json): FindingSummary =>
    ({ detector, subject: 's', evidence }) as unknown as FindingSummary

test('show renders one finding of every detector kind, in text and --json, with no stack trace', () => {
    const home = makeHome()
    try {
        const ids = Object.keys(EVIDENCE)
        seed(home, {
            apps: [{ id: 'shop' }],
            findings: ids.map((detector) => ({
                app: 'shop',
                detector,
                kind: detector.split('/')[1],
                subject: detector,
                evidence: EVIDENCE[detector],
            })),
        })
        const list = JSON.parse(cli(home, ['findings', '--json']).stdout) as {
            findings: { id: string; detector: string }[]
        }
        expect(list.findings).toHaveLength(ids.length)
        for (const row of list.findings) {
            const text = cli(home, ['show', row.id])
            expect(text.stderr, row.detector).not.toContain('TypeError')
            expect(text.stderr, row.detector).toBe('')
            expect(text.code, row.detector).toBe(0)
            expect(text.stdout, row.detector).toContain('evidence:')
            expect(text.stdout, row.detector).not.toMatch(
                /\b(testCount|leftOut|ageDays|packageManager)\b/,
            )
            const json = cli(home, ['show', row.id, '--json'])
            expect(json.code, row.detector).toBe(0)
            expect(JSON.parse(json.stdout).finding.detector).toBe(row.detector)
        }
    } finally {
        home.cleanup()
    }
}, 120_000)

test('one table of plain labels serves the CLI rows and the web evidence block', () => {
    expect(
        evidenceRows('ci/missing', EVIDENCE['ci/missing']).map((r) => r.label),
    ).toEqual([
        'Test files',
        'Examples',
        'Workflow template',
        'Commands it would run',
    ])
    for (const [detector, evidence] of Object.entries(EVIDENCE)) {
        const view = evidenceView(finding(detector, evidence))
        for (const [label] of 'rows' in view && view.kind === 'pairs' ?
            view.rows
        :   [])
            expect(label, detector).not.toMatch(/[a-z][A-Z]|_/)
    }
    const unknown = evidenceRows(
        'future/unknown-kind',
        EVIDENCE['future/unknown-kind'],
    )
    expect(unknown.map((r) => r.label)).toEqual([
        'Some new key',
        'List',
        'Flag',
    ])
    expect(unknown[0]?.value).not.toContain('{')
})

test('outdated packages are not shown as vulnerable packages on the web', () => {
    const view = evidenceView(
        finding('deps/outdated', EVIDENCE['deps/outdated']!),
    )
    expect(view.kind).not.toBe('packages')
})
