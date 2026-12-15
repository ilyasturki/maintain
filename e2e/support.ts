import { type ChildProcess, spawn } from 'node:child_process'
import { resolve } from 'node:path'
import { type Home, makeHome, seed } from '../tests/kit.ts'
import type { SeedFinding, SeedSpec } from '../tests/seed.ts'

const root = resolve(import.meta.dirname, '..')

export type Served = {
    url: string
    home: Home
    ids: Record<string, string>
    child: ChildProcess
    stop(): void
}

export const E2E_TOKEN = 'TEST-e2e-token'

export function startServe(
    home: Home,
    options: { host?: string; token?: string } = {},
): Promise<{ url: string; child: ChildProcess }> {
    const args = [resolve(root, 'src/cli.ts'), 'serve', '--port', '0']
    if (options.host) args.push('--host', options.host)
    const child = spawn('bun', args, {
        env: {
            ...process.env,
            ...home.env,
            MAINTAIN_TOKEN: options.token ?? E2E_TOKEN,
        },
        stdio: ['ignore', 'pipe', 'inherit'],
    })
    return new Promise((done, fail) => {
        let output = ''
        child.stdout?.on('data', (chunk: Buffer) => {
            output += chunk.toString()
            const match = /listening on http:\/\/[^:\s]+:(\d+)/.exec(output)
            if (match) done({ url: `http://127.0.0.1:${match[1]}`, child })
        })
        child.on('exit', (code) =>
            fail(new Error(`maintain serve exited with ${code}`)),
        )
    })
}

const MIN = 60_000
const agoIso = (minutes: number) =>
    new Date(Date.now() - minutes * MIN).toISOString()

const proof = (name: string, detail: string, ok = true, durationMs = 1200) => ({
    name,
    ok,
    detail,
    durationMs,
})

const quiet = Array.from({ length: 30 }, (_, i) => ({
    id: `quiet-${String(i + 1).padStart(2, '0')}`,
    stacks: [i % 3 === 0 ? 'go' : 'bun'] as ('go' | 'bun')[],
}))

export type Key =
    | 'astro'
    | 'flake'
    | 'ci'
    | 'journal'
    | 'landing'
    | 'gateway'
    | 'idea'
    | 'tasks'
    | 'shop'
    | 'prayer'
    | 'dismissed'

export const FIXTURE_KEYS: Record<Key, { app: string; subject: string }> = {
    astro: { app: 'site', subject: 'astro' },
    flake: { app: 'cli', subject: 'flake-inputs' },
    ci: { app: 'blog', subject: 'check' },
    journal: { app: 'journal', subject: 'no-ci' },
    landing: { app: 'landing', subject: 'no-remote' },
    gateway: { app: 'gateway', subject: 'tls-key' },
    idea: { app: 'todo', subject: 'undo-delete' },
    tasks: { app: 'tasks', subject: 'go-sum' },
    shop: { app: 'shop', subject: 'flake-lock' },
    prayer: { app: 'clock', subject: 'cargo-lock' },
    dismissed: { app: 'tasks', subject: 'old-note' },
}

function finding(
    key: Key,
    rest: Omit<SeedFinding, 'app' | 'subject'>,
): SeedFinding {
    const { app, subject } = FIXTURE_KEYS[key]
    return { app, subject, ...rest }
}

export function fixtureSpec(): SeedSpec {
    const merged = (minutes: number) => [
        {
            ts: agoIso(minutes),
            action: 'merged',
            detail: { from: 'fixing', to: 'merged' },
        },
    ]
    return {
        apps: [
            { id: 'site', stacks: ['bun'], tier: 'prod' },
            { id: 'cli', stacks: ['nix'] },
            { id: 'blog', stacks: ['nix'] },
            { id: 'journal', stacks: ['node'] },
            { id: 'landing', stacks: [] },
            { id: 'gateway', stacks: ['go'] },
            { id: 'todo', stacks: ['bun'] },
            { id: 'tasks', stacks: ['go'] },
            { id: 'shop', stacks: ['bun', 'nix'], tier: 'prod' },
            { id: 'clock', stacks: ['rust'] },
            ...quiet,
        ],
        runs: [
            { app: 'site', watcher: 'deps', finishedAt: agoIso(90) },
            { app: 'site', watcher: 'ci', finishedAt: agoIso(7) },
            {
                app: 'cli',
                watcher: 'security',
                finishedAt: agoIso(200),
                ok: false,
                error: 'osv-scanner: network unreachable',
            },
        ],
        findings: [
            finding('astro', {
                watcher: 'deps',
                kind: 'vuln',
                severity: 'medium',
                state: 'proposed',
                fix: 'deterministic',
                title: '1 vulnerable package: astro',
                detail: 'bun.lock locks 1 package with known security problems, 1 of them reachable in production.',
                evidence: {
                    packages: [
                        {
                            name: 'astro',
                            installed: '5.14.1',
                            severity: 'medium',
                            rule: 'cvss',
                            scope: 'production',
                            direct: true,
                            path: ['astro'],
                            fixedIn: '5.14.6',
                            advisories: [
                                {
                                    id: 'GHSA-aaaa-1111',
                                    aliases: [],
                                    summary: 'Open redirect',
                                    severity: 'medium',
                                    rule: 'cvss',
                                    fixed: '5.14.6',
                                },
                                {
                                    id: 'GHSA-bbbb-2222',
                                    aliases: [],
                                    summary: 'Path traversal',
                                    severity: 'low',
                                    rule: 'cvss',
                                    fixed: '5.14.4',
                                },
                            ],
                        },
                    ],
                },
                recipe: {
                    commands: [['bun', 'update', 'astro']],
                    allowedPaths: ['package.json', 'bun.lock'],
                },
                branch: 'maintain/astro-5-14-6',
                prUrl: 'https://example.invalid/pr/1',
                attempts: [
                    {
                        how: 'recipe',
                        outcome: 'proposed',
                        proofs: [
                            proof('Tests before', '49 passed', true, 8200),
                            proof('Tests after', '49 passed', true, 8400),
                            proof('Advisory scan after', 'clean', true, 2100),
                            proof(
                                'Diff limited to package.json, bun.lock',
                                'pass',
                                true,
                                40,
                            ),
                        ],
                        diff: {
                            files: [
                                { path: 'package.json', added: 1, removed: 1 },
                                { path: 'bun.lock', added: 14, removed: 14 },
                            ],
                            total: { added: 15, removed: 15 },
                        },
                    },
                ],
            }),
            finding('flake', {
                watcher: 'deps',
                kind: 'flake-input-stale',
                severity: 'low',
                state: 'proposed',
                fix: 'deterministic',
                title: 'Update 3 flake inputs, oldest was 46 days',
                detail: '3 flake inputs are behind. The oldest is 46 days old.',
                evidence: { input: 'nixpkgs', ageDays: 46, rev: 'abc1234' },
                attempts: [
                    {
                        how: 'recipe',
                        outcome: 'proposed',
                        proofs: [
                            proof(
                                'nix flake check before',
                                'green',
                                true,
                                31000,
                            ),
                            proof(
                                'nix flake check after',
                                'green',
                                true,
                                33000,
                            ),
                            proof(
                                'Diff limited to flake.lock',
                                'pass',
                                true,
                                30,
                            ),
                        ],
                        diff: {
                            files: [
                                { path: 'flake.lock', added: 9, removed: 9 },
                            ],
                            total: { added: 9, removed: 9 },
                        },
                    },
                ],
            }),
            finding('ci', {
                watcher: 'ci',
                kind: 'ci/red',
                severity: 'high',
                state: 'proposed',
                fix: 'agent',
                title: 'CI red on main since 14 Dec (check job)',
                detail: 'The check job has failed on main since 14 Dec.',
                evidence: {
                    class: 'test-failure',
                    failedStep: 'nix flake check',
                    log:
                        Array.from(
                            { length: 60 },
                            (_, i) => `line ${i + 1}: building`,
                        ).join('\n') + '\nerror: builder failed',
                },
                attempts: [
                    {
                        how: 'agent',
                        outcome: 'proposed',
                        costUsd: 0.42,
                        proofs: [
                            proof(
                                'Workflow on the branch',
                                'green',
                                true,
                                190000,
                            ),
                            proof('Diff', '2 files, 14 lines', true, 20),
                        ],
                        diff: {
                            files: [
                                {
                                    path: '.github/workflows/check.yml',
                                    added: 4,
                                    removed: 1,
                                },
                                { path: 'flake.nix', added: 6, removed: 3 },
                            ],
                            total: { added: 10, removed: 4 },
                        },
                    },
                ],
            }),
            finding('journal', {
                watcher: 'hygiene',
                kind: 'ci/missing',
                severity: 'medium',
                fix: 'manual',
                title: '145 test files and no CI workflow',
                detail: '145 test files exist and no CI workflow runs them.',
                evidence: { testFiles: 145, command: 'bun test' },
            }),
            finding('landing', {
                watcher: 'hygiene',
                kind: 'no-remote',
                severity: 'medium',
                fix: 'none',
                title: '9 landing apps have no git remote',
                detail: '9 landing apps have no git remote.',
            }),
            finding('gateway', {
                watcher: 'security',
                kind: 'secret',
                severity: 'high',
                state: 'needs_you',
                fix: 'manual',
                title: 'A private key file is tracked (tests/fixtures/tls/test.key), looks like a fixture',
                detail: 'tests/fixtures/tls/test.key is a private key tracked in git.',
                evidence: { path: 'tests/fixtures/tls/test.key' },
            }),
            finding('idea', {
                watcher: 'review',
                kind: 'idea',
                severity: 'info',
                fix: 'feature',
                title: 'Add an undo after deleting a task (3 near-identical confirmations found in the code)',
                detail: '3 near-identical delete confirmations were found in the code.',
            }),
            finding('tasks', {
                watcher: 'deps',
                kind: 'outdated',
                state: 'merged',
                fix: 'deterministic',
                title: 'go.sum minor updates (4 modules) merged, tests 261 passed',
                mergedAlone: true,
                mergedAt: agoIso(60 * 20),
                events: merged(60 * 20),
                attempts: [
                    {
                        how: 'recipe',
                        outcome: 'merged',
                        proofs: [proof('Tests after', '261 passed')],
                    },
                ],
            }),
            finding('shop', {
                watcher: 'deps',
                kind: 'flake-input-stale',
                state: 'merged',
                fix: 'deterministic',
                title: 'flake.lock updated, merged after CI green',
                mergedAlone: true,
                mergedAt: agoIso(60 * 30),
                events: merged(60 * 30),
                attempts: [
                    {
                        how: 'recipe',
                        outcome: 'merged',
                        proofs: [proof('CI', 'green')],
                    },
                ],
            }),
            finding('prayer', {
                watcher: 'deps',
                kind: 'outdated',
                state: 'merged',
                fix: 'deterministic',
                title: 'Cargo.lock patch updates merged',
                mergedAlone: true,
                mergedAt: agoIso(60 * 50),
                events: merged(60 * 50),
            }),
            finding('dismissed', {
                watcher: 'hygiene',
                kind: 'dirty',
                severity: 'low',
                state: 'dismissed',
                fix: 'none',
                title: 'Uncommitted notes older than 7 days',
                dismissReason: 'scratch notes, on purpose',
                events: Array.from({ length: 64 }, (_, i) => ({
                    ts: agoIso(60 * 5 + i * 17),
                    actor:
                        i % 4 === 0 ? ('user' as const) : ('watcher' as const),
                    action: 'detected',
                })),
            }),
        ],
    }
}

export async function serveFixture(
    spec: SeedSpec = fixtureSpec(),
    options: { host?: string; token?: string } = {},
): Promise<Served> {
    const home = makeHome()
    seed(home, spec)
    const { url, child } = await startServe(home, options)
    const ids: Record<string, string> = {}
    const response = await fetch(`${url}/api/findings?state=all`, {
        headers: { authorization: `Bearer ${options.token ?? E2E_TOKEN}` },
    }).catch(() => null)
    if (response?.ok) {
        const body = (await response.json()) as {
            findings: { id: string; appId: string; subject: string }[]
        }
        for (const [key, value] of Object.entries(FIXTURE_KEYS)) {
            const match = body.findings.find(
                (f) => f.appId === value.app && f.subject === value.subject,
            )
            if (match) ids[key] = match.id
        }
    }
    return {
        url,
        home,
        ids,
        child,
        stop: () => {
            child.kill()
            home.cleanup()
        },
    }
}

export async function api<T>(served: Served, path: string): Promise<T> {
    const response = await fetch(`${served.url}${path}`, {
        headers: { authorization: `Bearer ${E2E_TOKEN}` },
    })
    return (await response.json()) as T
}
