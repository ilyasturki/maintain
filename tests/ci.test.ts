import { afterEach, expect, test } from 'bun:test'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { openDb } from '../src/core/db.ts'
import { addApp } from '../src/core/registry.ts'
import { scan } from '../src/core/scan.ts'
import { ciDeprecatedRuntime } from '../src/detectors/ci/deprecated.ts'
import { ciFlaky } from '../src/detectors/ci/flaky.ts'
import { ciMissing, ciNotRunning } from '../src/detectors/ci/missing.ts'
import { ciBotPr, ciStalePr, makeCiStalePr } from '../src/detectors/ci/pulls.ts'
import { redact } from '../src/core/secrets.ts'
import { ciRed, makeCiRed } from '../src/detectors/ci/red.ts'
import { ciSilent } from '../src/detectors/ci/silent.ts'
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
const ago = (minutes: number): string =>
    new Date(Date.parse(NOW) - minutes * 60_000).toISOString()
const days = (n: number): string => ago(n * 1440)

function redWorld(
    log: string[],
    extra: Partial<Parameters<typeof ghCtx>[1]> = {},
) {
    return {
        runs: [
            apiRun({
                id: 7,
                conclusion: 'failure',
                createdAt: ago(120),
                updatedAt: ago(100),
                sha: 'abc',
            }),
        ],
        jobs: {
            7: [
                {
                    id: 70,
                    name: 'check',
                    conclusion: 'failure',
                    steps: [
                        { name: 'Check', conclusion: 'failure' },
                        { name: 'Setup', conclusion: 'success' },
                    ],
                },
            ],
        },
        logs: { 7: failedLog('check', 'Check', log) },
        ...extra,
    }
}

async function runRed(
    r: Repo,
    world: ReturnType<typeof redWorld>,
    tier: 'prod' | 'side' = 'side',
) {
    githubRepoFixture(r)
    return ciRed.run(appOf(r, { tier }), ghCtx(NOW, world))
}

test('ci/red reports a failed workflow with its run, failed step, commit and log', async () => {
    const r = repo()
    const [f] = await runRed(r, redWorld(['bun test', 'error: 1 test failed']))
    expect(f).toMatchObject({
        kind: 'red',
        subject: '.github/workflows/ci.yml',
        severity: 'medium',
        fix: 'agent',
    })
    expect(f?.detail).toContain('(cause not recognised)')
    expect(f?.evidence).toMatchObject({
        class: 'unknown',
        runId: 7,
        url: 'https://github.com/o/r/actions/runs/7',
        failedJobs: [{ name: 'check', steps: ['Check'] }],
        headCommit: { sha: 'abc', title: 'commit 7' },
        since: ago(100),
        log: 'bun test\nerror: 1 test failed',
    })
})

test('ci/red is high on a prod app and trims the log to 60 lines with secrets redacted', async () => {
    const r = repo()
    const lines = Array.from({ length: 100 }, (_, i) => `line ${i}`)
    lines.push(
        `using token ${'ghp_'}abcdefghijklmnopqrstuvwxyz0123456789 now`,
        'API_KEY=hunter2hunter2',
    )
    const [f] = await runRed(r, redWorld(lines), 'prod')
    expect(f?.severity).toBe('high')
    const evidence = (f?.evidence ?? {}) as Record<string, unknown>
    const log = String(evidence['log'])
    expect(log.split('\n')).toHaveLength(60)
    expect(log).not.toContain('ghp_')
    expect(log).not.toContain('hunter2')
    expect(log).toContain('[redacted]')
})

test('ci/red waits for the settle time: 29 minutes is quiet, 30 reports', async () => {
    const r = repo()
    githubRepoFixture(r)
    const world = (updated: number) =>
        redWorld(['boom'], {
            runs: [
                apiRun({
                    id: 7,
                    conclusion: 'failure',
                    createdAt: ago(updated + 5),
                    updatedAt: ago(updated),
                }),
            ],
        })
    const detector = makeCiRed()
    expect(await detector.run(appOf(r), ghCtx(NOW, world(29)))).toHaveLength(0)
    expect(await detector.run(appOf(r), ghCtx(NOW, world(30)))).toHaveLength(1)
    const quick = makeCiRed({ settleMs: 5 * 60_000 })
    expect(await quick.run(appOf(r), ghCtx(NOW, world(6)))).toHaveLength(1)
})

test('ci/red ignores green, running, dynamic and superseded runs, and reports each workflow on its own', async () => {
    const r = repo()
    githubRepoFixture(r)
    const runs = [
        apiRun({
            id: 1,
            workflowId: 1,
            conclusion: 'failure',
            createdAt: days(3),
        }),
        apiRun({
            id: 2,
            workflowId: 1,
            conclusion: 'success',
            createdAt: days(2),
        }),
        apiRun({
            id: 3,
            workflowId: 2,
            path: '.github/workflows/e2e.yml',
            conclusion: 'failure',
            createdAt: days(2),
        }),
        apiRun({
            id: 4,
            workflowId: 3,
            path: '.github/workflows/lint.yml',
            conclusion: 'success',
            createdAt: days(1),
        }),
        apiRun({
            id: 5,
            workflowId: 4,
            path: 'dynamic/dependabot/x',
            event: 'dynamic',
            conclusion: 'failure',
            createdAt: days(1),
        }),
        apiRun({
            id: 6,
            workflowId: 5,
            path: '.github/workflows/new.yml',
            status: 'in_progress',
            conclusion: null,
            createdAt: ago(60),
        }),
    ]
    const found = await ciRed.run(
        appOf(r),
        ghCtx(NOW, { runs, jobs: {}, logs: {} }),
    )
    expect(found.map((f) => f.subject)).toEqual(['.github/workflows/e2e.yml'])
})

test('ci/red classifies a nix hash mismatch, finds the file and offers a recipe that fixes it', async () => {
    const r = repo({
        files: {
            'nix/package.nix':
                'outputHash = "sha256-OLDOLDOLDOLDOLDOLDOLDOLDOLDOLDOLDOLDOLDOLDO=";\n',
        },
    })
    const [f] = await runRed(
        r,
        redWorld([
            'error: hash mismatch in fixed-output derivation',
            '         specified: sha256-OLDOLDOLDOLDOLDOLDOLDOLDOLDOLDOLDOLDOLDOLDO=',
            '            got:    sha256-NEWNEWNEWNEWNEWNEWNEWNEWNEWNEWNEWNEWNEWNEWN=',
        ]),
    )
    expect(f).toMatchObject({ fix: 'deterministic' })
    expect(f?.detail).toContain('a nix hash is out of date')
    expect(f?.evidence).toMatchObject({
        class: 'nix-hash-mismatch',
        specified: 'sha256-OLDOLDOLDOLDOLDOLDOLDOLDOLDOLDOLDOLDOLDOLDO=',
        got: 'sha256-NEWNEWNEWNEWNEWNEWNEWNEWNEWNEWNEWNEWNEWNEWN=',
        file: 'nix/package.nix',
    })
    expect(f?.recipe?.allowedPaths).toEqual(['nix/package.nix'])
    const [cmd, ...args] = f?.recipe?.commands[0] ?? []
    const run = Bun.spawnSync([cmd as string, ...args], { cwd: r.path })
    expect(run.exitCode).toBe(0)
    expect(readFileSync(join(r.path, 'nix/package.nix'), 'utf8')).toBe(
        'outputHash = "sha256-NEWNEWNEWNEWNEWNEWNEWNEWNEWNEWNEWNEWNEWNEWN=";\n',
    )
})

test('a hash mismatch whose specified hash is not in the repo goes to the agent', async () => {
    const r = repo({ files: { 'a.txt': 'x' } })
    const [f] = await runRed(
        r,
        redWorld([
            'hash mismatch',
            'specified: sha256-AAAA=',
            'got: sha256-BBBB=',
        ]),
    )
    expect(f?.fix).toBe('agent')
    expect(f?.evidence).toMatchObject({ file: null })
})

test('lint and format failures use the repo own fix script, else go to the agent', async () => {
    const withScript = repo({
        files: {
            'package.json': JSON.stringify({
                scripts: { 'lint:fix': 'oxlint --fix', test: 'x' },
            }),
        },
    })
    const [a] = await runRed(
        withScript,
        redWorld(['[warn] Code style issues found in 3 files']),
    )
    expect(a).toMatchObject({
        fix: 'deterministic',
        recipe: { commands: [['npm', 'run', 'lint:fix']] },
    })
    expect(a?.detail).toContain('lint or formatting')
    const without = repo({ files: { 'package.json': '{}' } })
    const [b] = await runRed(without, redWorld(['oxlint found 3 errors']))
    expect(b).toMatchObject({ fix: 'agent' })
    expect(b?.detail).toContain('lint or formatting')
})

test('oom and infrastructure failures are fix none with a rerun suggestion', async () => {
    const r = repo()
    const [oom] = await runRed(
        r,
        redWorld(['Process completed with exit code 137.']),
    )
    expect(oom).toMatchObject({ fix: 'none' })
    expect(oom?.detail).toContain('out of memory')
    expect(oom?.evidence).toMatchObject({ class: 'oom', infra: true })
    const [net] = await runRed(r, redWorld(['npm ERR! code ETIMEDOUT']))
    expect(net?.evidence).toMatchObject({ class: 'infra', infra: true })
    expect(net).toMatchObject({ fix: 'none' })
    expect(net?.detail).toContain('Rerun')
    const [lost] = await runRed(
        r,
        redWorld(['The runner has received a shutdown signal.']),
    )
    expect(lost?.evidence).toMatchObject({ class: 'infra' })
})

test('an e2e timeout is flaky when a rerun of the same commit passed, else for the agent', async () => {
    const r = repo()
    const log = ['Error: Test timeout of 30000ms exceeded.']
    const [hard] = await runRed(r, redWorld(log))
    expect(hard).toMatchObject({ fix: 'agent' })
    expect(hard?.detail).toContain('a browser test timed out')
    githubRepoFixture(r)
    const runs = [
        apiRun({
            id: 7,
            conclusion: 'failure',
            createdAt: ago(300),
            sha: 'abc',
        }),
        apiRun({
            id: 8,
            conclusion: 'success',
            createdAt: ago(290),
            sha: 'abc',
        }),
        apiRun({
            id: 9,
            conclusion: 'failure',
            createdAt: ago(120),
            sha: 'def',
        }),
    ]
    const found = await ciRed.run(
        appOf(r),
        ghCtx(
            NOW,
            redWorld(log, {
                runs,
                logs: { 9: failedLog('c', 's', log) },
                jobs: {},
            }),
        ),
    )
    expect(found[0]?.evidence).toMatchObject({ class: 'e2e-timeout' })
    const same = [
        apiRun({
            id: 8,
            conclusion: 'success',
            createdAt: ago(300),
            sha: 'abc',
        }),
        apiRun({
            id: 9,
            conclusion: 'failure',
            createdAt: ago(120),
            sha: 'abc',
        }),
    ]
    const [flaky] = await ciRed.run(
        appOf(r),
        ghCtx(
            NOW,
            redWorld(log, {
                runs: same,
                logs: { 9: failedLog('c', 's', log) },
                jobs: {},
            }),
        ),
    )
    expect(flaky).toMatchObject({ fix: 'none' })
    expect(flaky?.detail).toContain('passes on a rerun')
    expect(flaky?.evidence).toMatchObject({ class: 'flaky', rerunPassed: true })
})

test('a permissions failure is manual and carries the exact gh call', async () => {
    const r = repo()
    const [f] = await runRed(
        r,
        redWorld(['RequestError: Resource not accessible by integration']),
    )
    expect(f).toMatchObject({ fix: 'manual' })
    expect(f?.evidence).toMatchObject({
        class: 'permissions',
        ghCall: 'gh api -X PUT repos/o/r/actions/permissions/workflow -f default_workflow_permissions=write -F can_approve_pull_request_reviews=true',
    })
})

test('redact masks tokens, keys, bearer values and private keys', () => {
    const out = redact(
        'AKIA'
            + 'ABCDEFGHIJKLMNOP\npassword: "s3cr3t"\nAuthorization: Bearer abcdefghijklmnop12345\n-----BEGIN RSA '
            + 'PRIVATE KEY-----\nMIIB\n-----END RSA '
            + 'PRIVATE KEY-----\nplain text stays',
    )
    expect(out).not.toMatch(/AKIA|s3cr3t|abcdefghijklmnop|MIIB/)
    expect(out).toContain('plain text stays')
})

test('a missing or logged-out gh is a failed run with a clear error', async () => {
    const r = repo()
    githubRepoFixture(r)
    const missing = {
        code: 127,
        stdout: '',
        stderr: 'Executable not found in $PATH: "gh"',
        timedOut: false,
        missing: 'gh',
    }
    await expect(
        ciRed.run(appOf(r), ghCtx(NOW, { fail: missing })),
    ).rejects.toThrow('gh is not installed')
    const out = {
        code: 4,
        stdout: '',
        stderr: 'To get started with GitHub CLI, please run:  gh auth login',
        timedOut: false,
    }
    await expect(
        ciRed.run(appOf(r), ghCtx(NOW, { fail: out })),
    ).rejects.toThrow('gh is not logged in')
    const other = {
        code: 1,
        stdout: '',
        stderr: 'HTTP 404: Not Found',
        timedOut: false,
    }
    await expect(
        ciRed.run(appOf(r), ghCtx(NOW, { fail: other })),
    ).rejects.toThrow('HTTP 404')
})

test('detectors needing GitHub skip an app with no GitHub remote', async () => {
    const none = repo()
    expect(ciRed.applies(appOf(none, { remote: null }))).toBe(false)
    const elsewhere = repo()
    elsewhere.git('remote', 'add', 'origin', 'git@gitlab.com:o/r.git')
    const ctx = ghCtx(NOW)
    expect(await ciRed.run(appOf(elsewhere), ctx)).toEqual([])
    expect(ctx.ghCalls).toHaveLength(0)
})

test('two scans of unchanged GitHub state leave the findings table and events untouched', async () => {
    const r = repo({
        files: {
            'a.test.ts': '',
            'package.json': JSON.stringify({ scripts: { test: 'vitest' } }),
        },
    })
    githubRepoFixture(r)
    const db = openDb(':memory:')
    const ctx = ghCtx(NOW, redWorld(['boom']))
    const { app } = await addApp(db, ctx, r.path)
    const detectors = [
        ciRed,
        ciFlaky,
        ciStalePr,
        ciBotPr,
        ciSilent,
        ciDeprecatedRuntime,
        ciMissing,
        ciNotRunning,
    ]
    const snapshot = () => ({
        findings: db.query('SELECT * FROM findings ORDER BY id').all(),
        events: db.query('SELECT * FROM events ORDER BY id').all(),
    })
    const first = await scan(db, ctx, [app], { detectors })
    expect(first.every((run) => run.ok)).toBe(true)
    const before = snapshot()
    expect(before.findings.length).toBeGreaterThan(1)
    await scan(db, ctx, [app], { detectors })
    expect(snapshot()).toEqual(before)
})

test('ci/flaky needs two red-then-green pairs on the same commit in the last 20 runs', async () => {
    const r = repo()
    githubRepoFixture(r)
    const one = [
        apiRun({ id: 1, conclusion: 'failure', createdAt: days(5), sha: 'a' }),
        apiRun({ id: 2, conclusion: 'success', createdAt: days(5), sha: 'a' }),
        apiRun({ id: 3, conclusion: 'success', createdAt: days(4), sha: 'b' }),
    ]
    expect(await ciFlaky.run(appOf(r), ghCtx(NOW, { runs: one }))).toEqual([])
    const two = [
        ...one,
        apiRun({
            id: 4,
            conclusion: 'success',
            attempt: 2,
            createdAt: days(3),
            sha: 'c',
        }),
    ]
    const [f] = await ciFlaky.run(appOf(r), ghCtx(NOW, { runs: two }))
    expect(f).toMatchObject({
        kind: 'flaky',
        severity: 'low',
        fix: 'none',
        subject: '.github/workflows/ci.yml',
    })
    expect(f?.evidence).toMatchObject({
        pairs: [
            { sha: 'a', via: 'new run' },
            { sha: 'c', via: 'rerun' },
        ],
    })
})

test('ci/flaky only looks at the last 20 runs', async () => {
    const r = repo()
    githubRepoFixture(r)
    const old = [
        apiRun({ id: 1, conclusion: 'failure', createdAt: days(40), sha: 'a' }),
        apiRun({ id: 2, conclusion: 'success', createdAt: days(40), sha: 'a' }),
        apiRun({ id: 3, conclusion: 'failure', createdAt: days(39), sha: 'b' }),
        apiRun({ id: 4, conclusion: 'success', createdAt: days(39), sha: 'b' }),
    ]
    const recent = Array.from({ length: 20 }, (_, i) =>
        apiRun({
            id: 100 + i,
            conclusion: 'success',
            createdAt: days(20 - i),
            sha: `s${i}`,
        }),
    )
    expect(
        await ciFlaky.run(appOf(r), ghCtx(NOW, { runs: [...old, ...recent] })),
    ).toEqual([])
})

test('ci/silent flags commits with no run in 7 days, and only then', async () => {
    const r = repo({ files: { '.github/workflows/ci.yml': 'on: push\n' } })
    githubRepoFixture(r)
    const now = new Date(Date.now() + 60_000).toISOString()
    const [f] = await ciSilent.run(
        appOf(r),
        ghCtx(now, {
            runs: [apiRun({ id: 1, createdAt: '2020-01-01T00:00:00Z' })],
        }),
    )
    expect(f).toMatchObject({ kind: 'silent', severity: 'high', fix: 'manual' })
    expect(f?.evidence).toMatchObject({
        commits: 1,
        workflows: ['.github/workflows/ci.yml'],
    })
    const running = [apiRun({ id: 2, createdAt: new Date().toISOString() })]
    expect(await ciSilent.run(appOf(r), ghCtx(now, { runs: running }))).toEqual(
        [],
    )
    const later = new Date(Date.now() + 30 * 86_400_000).toISOString()
    expect(await ciSilent.run(appOf(r), ghCtx(later, { runs: [] }))).toEqual([])
    const bare = repo()
    githubRepoFixture(bare)
    expect(await ciSilent.run(appOf(bare), ghCtx(now, { runs: [] }))).toEqual(
        [],
    )
})

test('ci/missing writes a workflow recipe from the stack template and the recipe works', async () => {
    const r = repo({
        files: {
            'package.json': JSON.stringify({ scripts: { test: 'bun test' } }),
            'bun.lock': '',
            'src/a.test.ts': '',
            'src/b.test.ts': '',
        },
    })
    const app = appOf(r, { remote: null, stacks: ['bun'] })
    const [f] = await ciMissing.run(app, ghCtx(NOW))
    expect(f).toMatchObject({
        kind: 'missing',
        severity: 'medium',
        fix: 'deterministic',
    })
    expect(f?.evidence).toMatchObject({
        testCount: 2,
        template: 'bun',
        commands: ['bun install --frozen-lockfile', 'bun run test'],
    })
    expect(f?.recipe?.allowedPaths).toEqual(['.github/workflows/*.yml'])
    for (const { path, content } of f?.recipe?.writes ?? []) {
        mkdirSync(join(r.path, dirname(path)), { recursive: true })
        writeFileSync(join(r.path, path), content)
    }
    const written = readFileSync(
        join(r.path, '.github/workflows/ci.yml'),
        'utf8',
    )
    expect(written).toContain('bun run test')
    expect(written).toMatch(/uses: actions\/checkout@[0-9a-f]{40}/)
    expect(await ciMissing.run(app, ghCtx(NOW))).toEqual([])
})

test('ci/missing picks go, rust, python and nix templates and ignores the npm default test script', async () => {
    const cases: [Record<string, string>, string][] = [
        [{ 'go.mod': 'module x', 'a_test.go': '' }, 'go'],
        [{ 'Cargo.toml': '', 'tests/it.rs': '' }, 'rust'],
        [{ 'pyproject.toml': '', 'tests/test_a.py': '' }, 'python'],
        [
            {
                'flake.nix':
                    '{ outputs = { self }: { checks.x86_64-linux.t = 1; }; }',
            },
            'nix',
        ],
    ]
    for (const [files, template] of cases) {
        const r = repo({ files })
        const [f] = await ciMissing.run(appOf(r, { remote: null }), ghCtx(NOW))
        expect(f?.evidence).toMatchObject({ template })
    }
    const none = repo({
        files: {
            'package.json': JSON.stringify({
                scripts: { test: 'echo "Error: no test specified" && exit 1' },
            }),
            'flake.nix': '{ }',
        },
    })
    expect(
        await ciMissing.run(appOf(none, { remote: null }), ghCtx(NOW)),
    ).toEqual([])
})

test('ci/not-running leaves a missing remote to hygiene/no-remote and covers a remote with no run in 60 days', async () => {
    const local = repo({ files: { '.github/workflows/ci.yml': 'on: push\n' } })
    expect(
        await ciNotRunning.run(appOf(local, { remote: null }), ghCtx(NOW)),
    ).toEqual([])

    const hosted = repo({ files: { '.github/workflows/ci.yml': 'on: push\n' } })
    githubRepoFixture(hosted)
    const now = new Date(Date.now() + 60_000).toISOString()
    const [b] = await ciNotRunning.run(
        appOf(hosted),
        ghCtx(now, {
            runs: [apiRun({ id: 1, createdAt: '2020-01-01T00:00:00Z' })],
        }),
    )
    expect(b).toMatchObject({ subject: 'no-recent-run' })
    const fresh = [
        apiRun({
            id: 2,
            createdAt: new Date(Date.now() - 86_400_000).toISOString(),
        }),
    ]
    expect(
        await ciNotRunning.run(appOf(hosted), ghCtx(now, { runs: fresh })),
    ).toEqual([])
    const noWorkflow = repo()
    expect(
        await ciNotRunning.run(appOf(noWorkflow, { remote: null }), ghCtx(NOW)),
    ).toEqual([])
})

const pull = (n: number, over: Record<string, unknown> = {}) => ({
    number: n,
    title: `PR ${n}`,
    user: { login: 'someone', type: 'User' },
    draft: false,
    created_at: days(20),
    updated_at: days(20),
    html_url: `https://github.com/o/r/pull/${n}`,
    head: { sha: `h${n}` },
    ...over,
})
const green = [{ name: 'ci', status: 'completed', conclusion: 'success' }]
const red = [{ name: 'e2e', status: 'completed', conclusion: 'failure' }]
const bot = { login: 'dependabot[bot]', type: 'Bot' }

test('ci/stale-pr reports idle pull requests at the threshold with author, age and checks', async () => {
    const r = repo()
    githubRepoFixture(r)
    const pulls = [
        pull(1, { updated_at: days(14), created_at: days(30) }),
        pull(2, { updated_at: days(13) }),
        pull(3, { updated_at: days(30), user: bot }),
        pull(4, { updated_at: days(30), user: bot }),
        pull(5, { updated_at: days(30), draft: true }),
    ]
    const checks = { h1: red, h2: green, h3: green, h4: red }
    const found = await ciStalePr.run(appOf(r), ghCtx(NOW, { pulls, checks }))
    expect(found.map((f) => f.subject)).toEqual(['#1', '#3'])
    expect(found[0]).toMatchObject({ severity: 'low', fix: 'none' })
    expect(found[0]?.evidence).toMatchObject({
        number: 1,
        title: 'PR 1',
        author: 'someone',
        ageDays: 30,
        idleDays: 14,
        checks: 'red',
        failingChecks: ['e2e'],
    })
    expect(found[1]?.evidence).toMatchObject({ mergeable: true })
    expect(found[1]?.title).toBe(
        'A proposed change has been waiting for 30 days',
    )
    const custom = makeCiStalePr({ staleDays: 13 })
    expect(
        await custom.run(appOf(r), ghCtx(NOW, { pulls, checks })),
    ).toHaveLength(3)
})

test('ci/bot-pr names green bot pull requests older than a day as mergeable and red ones after 3 days', async () => {
    const r = repo()
    githubRepoFixture(r)
    const pulls = [
        pull(1, { user: bot, created_at: days(2), updated_at: days(2) }),
        pull(2, { user: bot, created_at: ago(60), updated_at: ago(60) }),
        pull(3, { user: bot, created_at: days(4), updated_at: days(4) }),
        pull(4, { user: bot, created_at: days(2), updated_at: days(2) }),
        pull(5, { user: bot, created_at: days(30), updated_at: days(30) }),
        pull(6, { created_at: days(5), updated_at: days(5) }),
    ]
    const checks = {
        h1: green,
        h2: green,
        h3: red,
        h4: red,
        h5: green,
        h6: green,
    }
    const found = await ciBotPr.run(appOf(r), ghCtx(NOW, { pulls, checks }))
    expect(found.map((f) => f.subject)).toEqual(['#1', '#3'])
    expect(found[0]?.evidence).toMatchObject({
        mergeable: true,
        checks: 'green',
    })
    expect(found[1]?.evidence).toMatchObject({
        mergeable: false,
        failingChecks: ['e2e'],
    })
    expect(found[1]?.detail).toContain('e2e')
})

test('ci/deprecated-runtime reads annotations of the latest run even when it is green', async () => {
    const r = repo()
    githubRepoFixture(r)
    const world = {
        runs: [apiRun({ id: 1, conclusion: 'success', createdAt: days(1) })],
        jobs: { 1: [{ id: 11, name: 'check', conclusion: 'success' }] },
        annotations: {
            11: [
                {
                    message:
                        'Node.js 16 actions are deprecated. Please update to Node.js 20.',
                },
                { message: 'unrelated notice' },
            ],
        },
    }
    const [f] = await ciDeprecatedRuntime.run(appOf(r), ghCtx(NOW, world))
    expect(f).toMatchObject({
        kind: 'deprecated-runtime',
        severity: 'low',
        fix: 'agent',
    })
    expect(f?.evidence).toMatchObject({
        class: 'deprecated-runtime',
        messages: [
            'Node.js 16 actions are deprecated. Please update to Node.js 20.',
        ],
    })
    const clean = { ...world, annotations: {} }
    expect(await ciDeprecatedRuntime.run(appOf(r), ghCtx(NOW, clean))).toEqual(
        [],
    )
})

const recorded = (name: string): any =>
    JSON.parse(readFileSync(join(import.meta.dir, 'fixtures/gh', name), 'utf8'))

test('detectors read GitHub JSON recorded from a real repository', async () => {
    const r = repo()
    githubRepoFixture(r)
    const runs = recorded('runs.json').workflow_runs
    const jobs = recorded('jobs.json').jobs
    const pulls = recorded('pulls.json')
    const checkRuns = recorded('check-runs.json').check_runs
    const now = new Date(
        Date.parse(pulls[0].updated_at) + 5 * 86_400_000,
    ).toISOString()
    const world = {
        runs,
        jobs: { [runs[0].id]: jobs },
        pulls,
        checks: { [pulls[0].head.sha]: checkRuns },
        annotations: {},
    }
    expect(await ciRed.run(appOf(r), ghCtx(now, world))).toEqual([])
    expect(await ciDeprecatedRuntime.run(appOf(r), ghCtx(now, world))).toEqual(
        [],
    )

    const failing = structuredClone(world)
    failing.runs[0] = { ...runs[0], conclusion: 'failure' }
    const [found] = await ciRed.run(appOf(r), ghCtx(now, failing))
    expect(found?.subject).toBe(runs[0].path)
    expect(found?.evidence).toMatchObject({
        runId: runs[0].id,
        url: runs[0].html_url,
    })

    const state = checkRuns.some(
        (c: { conclusion: string | null }) => c.conclusion === 'failure',
    )
    const bots = await ciBotPr.run(appOf(r), ghCtx(now, world))
    expect(bots.length).toBeLessThanOrEqual(1)
    if (state)
        expect(bots[0]?.evidence).toMatchObject({
            number: pulls[0].number,
            checks: 'red',
        })
})
