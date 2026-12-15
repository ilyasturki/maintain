import { afterEach, expect, test } from 'bun:test'
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { getFinding, setIntent, transition } from '../src/core/finding.ts'
import { fakeCtx, realCtx } from '../src/core/ctx.ts'
import { getMeta } from '../src/core/meta.ts'
import { checkEligibility } from '../src/fix/eligibility.ts'
import { DEFAULT_POLICY } from '../src/core/policy.ts'
import { attemptFix } from '../src/fix/index.ts'
import { execCheck, parseOutput } from '../src/jobs/check.ts'
import { nextRunAt, planJobs } from '../src/jobs/due.ts'
import { jobByName, loadJobs } from '../src/jobs/load.ts'
import { parseJob } from '../src/jobs/parse.ts'
import { PARKED_KEY } from '../src/review/run.ts'
import { runJob } from '../src/jobs/run.ts'
import { getState, listRuns, trust } from '../src/jobs/store.ts'
import { spentThisMonth } from '../src/review/store.ts'
import { sandboxAvailable } from '../src/fix/sandbox.ts'
import { type World, makeWorld, noLicense } from './fixkit.ts'
import { cli } from './kit.ts'

let world: World | null = null
afterEach(() => {
    world?.cleanup()
    world = null
})

const VERIFY = '[verify]\ncommand = "sh test.sh"\n'

async function setup(
    options: Parameters<typeof makeWorld>[0] = {},
): Promise<World> {
    world = await makeWorld({ detectors: [noLicense], ...options })
    return world
}

const jobsDir = (w: World): string => join(w.home.path, 'config', 'jobs')

function writeJob(
    w: World,
    name: string,
    toml: string,
    files: Record<string, string> = {},
): void {
    for (const dir of [jobsDir(w), join(w.home.path, 'config/maintain/jobs')]) {
        mkdirSync(dir, { recursive: true })
        writeFileSync(join(dir, `${name}.toml`), toml)
        for (const [file, content] of Object.entries(files))
            writeFileSync(join(dir, file), content)
    }
}

const MODE = (w: World): string => join(jobsDir(w), 'mode')
const setMode = (w: World, mode: string): void => writeFileSync(MODE(w), mode)

const FINDING = (severity: string, subject = 'a.txt'): string =>
    JSON.stringify([
        { subject, title: `Problem in ${subject}`, severity, detail: 'why' },
    ])

function simpleCheck(w: World, extra = ''): void {
    writeJob(
        w,
        'simple',
        `kind = "check"\napps = ["${w.app.id}"]\nevery = "1h"\nrun = ["sh", "{dir}/simple.sh"]\n${extra}`,
        {
            'simple.sh': `m=$(cat "$(dirname "$0")/mode")
case "$m" in
  green) exit 0 ;;
  red) echo '${FINDING('critical')}'; exit 1 ;;
  garbage) echo 'not json'; exit 1 ;;
  crash) echo boom >&2; exit 2 ;;
  write) echo x > intruder.txt; exit 0 ;;
  *) exit 0 ;;
esac
`,
        },
    )
    setMode(w, 'green')
}

async function loaded(w: World, name: string) {
    const all = await loadJobs(w.ctx, w.db, w.env.configDir, [w.app])
    const entry = jobByName(all, name, w.app.id)
    if (!entry) throw new Error(`no job ${name}: ${JSON.stringify(all.errors)}`)
    return entry
}

async function run(w: World, name: string, dryRun = false) {
    return runJob(w.env, await loaded(w, name), w.app, {
        manual: true,
        dryRun,
    })
}

const jobFindings = (w: World, job: string) =>
    w.db
        .query<
            { id: string; state: string; severity: string; fix: string },
            [string]
        >(
            'SELECT id, state, severity, fix FROM findings WHERE detector = ? ORDER BY id',
        )
        .all(`job/${job}`)

const file = (name: string, text: string): string =>
    parseJob({ file: `/c/jobs/${name}.toml`, text, source: 'global' }).name

const sample = (n: number, over: object = {}) => ({
    subject: `s${n}`,
    title: `t${n}`,
    severity: 'low',
    ...over,
})

const BAD = (text: string, source: 'global' | 'repo' = 'global'): string => {
    try {
        parseJob({ file: '/c/jobs/x.toml', text, source })
    } catch (error) {
        return (error as Error).message
    }
    return 'accepted'
}

test('a job file is strict: unknown keys, shell strings and missing parts name the problem', () => {
    const ok =
        'kind = "check"\napps = ["shop"]\nevery = "6h"\nrun = ["a", "b"]\n'
    expect(file('x', ok)).toBe('x')
    expect(BAD(`${ok}colour = "red"`)).toContain('unknown key colour')
    expect(BAD(ok.replace('["a", "b"]', '"a b"'))).toContain(
        'never a shell string',
    )
    expect(BAD(ok.replace('every = "6h"\n', ''))).toContain('every')
    expect(BAD(ok.replace('apps = ["shop"]\n', ''))).toContain(
        'apps or tier is missing',
    )
    expect(BAD(`${ok}tier = "prod"`)).toContain('apps or tier, not both')
    expect(BAD(`${ok}network = "no"`)).toContain('network')
    expect(BAD(`${ok}fix = ["a"]`)).toContain('fixPaths is missing')
    expect(BAD(`${ok}fixPaths = ["a"]`)).toContain('fixPaths needs a fix')
    expect(BAD('kind = "other"')).toContain('kind')
    expect(BAD(ok.replace('check', 'agent'))).toContain('unknown key run')
    expect(BAD(ok, 'repo')).toContain('remove apps and tier')
    expect(() =>
        parseJob({ file: '/c/jobs/Bad Name.toml', text: ok, source: 'global' }),
    ).toThrow(/job name/)
    const agent =
        'kind = "agent"\ntier = "prod"\nevery = "1d"\nprompt = "p.md"\npaths = ["src/**"]\n'
    expect(BAD(agent)).toBe('accepted')
    expect(BAD(agent.replace('1d', '12h'))).toContain('1d or more')
    expect(BAD(agent.replace('p.md', '../p.md'))).toContain(
        'beside the job file',
    )
    expect(BAD(`${agent}budgetUsdPerRun = 0`)).toContain('budgetUsdPerRun')
    expect(BAD(`${agent}fix = ["x"]`)).toContain('unknown key fix')
})

test('the output of a check is parsed by the tool: severity cap, dedupe, cap of 20, redaction, size', () => {
    const critical = parseOutput(
        JSON.stringify([sample(1, { severity: 'critical' })]),
    )
    expect(
        critical.status === 'findings' && critical.findings[0]?.severity,
    ).toBe('critical')
    const many = parseOutput(
        JSON.stringify([
            ...Array.from({ length: 30 }, (_, i) => sample(i)),
            sample(1),
        ]),
    )
    expect(many.status === 'findings' && many.findings.length).toBe(20)
    expect(many.status === 'findings' && many.dropped).toBe(11)
    const secret = ['ghp', 'a'.repeat(36)].join('_')
    const leaky = parseOutput(
        JSON.stringify([
            sample(1, {
                detail: `token ${secret}`,
                evidence: { header: `Bearer ${'x'.repeat(30)}` },
            }),
        ]),
    )
    expect(JSON.stringify(leaky)).not.toContain(secret)
    expect(JSON.stringify(leaky)).not.toContain('x'.repeat(30))
    const big = parseOutput(`[${'1,'.repeat(600_000)}1]`)
    expect(big.status === 'broken' && big.reason).toContain('more than 1 MB')
    expect(parseOutput('[]')).toMatchObject({ status: 'broken' })
    expect(parseOutput('{}')).toMatchObject({ status: 'broken' })
    expect(parseOutput(JSON.stringify([{ subject: 'a' }]))).toMatchObject({
        status: 'broken',
    })
    expect(
        parseOutput(JSON.stringify([sample(1, { severity: 'urgent' })])),
    ).toMatchObject({ status: 'broken' })
})

test('exit codes: 0 is green, 1 is findings, anything else or a timeout is the job being broken', async () => {
    const job = parseJob({
        file: '/c/jobs/x.toml',
        text: 'kind = "check"\napps = ["a"]\nevery = "1h"\nrun = ["x"]\n',
        source: 'global',
    })
    if (job.kind !== 'check') throw new Error('kind')
    const outcome = (result: object) =>
        execCheck(fakeCtx({ exec: { x: result } } as never), job, ['x'], {
            cwd: '/',
            env: {},
        })
    expect(await outcome({ code: 0 })).toEqual({ status: 'green' })
    expect(await outcome({ code: 1, stdout: FINDING('low') })).toMatchObject({
        status: 'findings',
    })
    expect(await outcome({ code: 2, stderr: 'boom' })).toMatchObject({
        status: 'broken',
        reason: expect.stringContaining('code 2'),
    })
    expect(await outcome({ code: null, timedOut: true })).toMatchObject({
        status: 'broken',
        reason: expect.stringContaining('longer than'),
    })
})

test('a check goes green, finds, and resolves when it goes green again', async () => {
    const w = await setup()
    simpleCheck(w)
    const green = await run(w, 'simple')
    expect(green).toMatchObject({ status: 'green', found: 0 })
    setMode(w, 'red')
    const red = await run(w, 'simple')
    expect(red).toMatchObject({ status: 'findings', found: 1 })
    const [row] = jobFindings(w, 'simple')
    expect(row).toMatchObject({
        state: 'open',
        severity: 'high',
        fix: 'manual',
    })
    const stored = getFinding(w.db, row?.id as string)
    expect(stored?.watcher).toBe('jobs')
    expect(stored?.detail).toContain('From your job simple.')
    setMode(w, 'green')
    await run(w, 'simple')
    expect(jobFindings(w, 'simple')[0]?.state).toBe('resolved')
    setMode(w, 'red')
    await run(w, 'simple')
    expect(jobFindings(w, 'simple')[0]?.state).toBe('open')
    const runs = listRuns(w.db, 'simple')
    expect(runs.map((r) => r.status)).toEqual([
        'findings',
        'green',
        'findings',
        'green',
    ])
    expect(runs[0]?.fileHash).toHaveLength(64)
})

test('a dismissed job finding stays dismissed while the job keeps reporting it', async () => {
    const w = await setup()
    simpleCheck(w)
    setMode(w, 'red')
    await run(w, 'simple')
    const id = jobFindings(w, 'simple')[0]?.id as string
    transition(w.db, id, 'dismissed', { actor: 'user', now: w.ctx.now() })
    await run(w, 'simple')
    expect(jobFindings(w, 'simple')[0]?.state).toBe('dismissed')
})

test('a broken job is shown once, backed off, never a finding, and switched off after three failures', async () => {
    const w = await setup()
    simpleCheck(w)
    setMode(w, 'red')
    await run(w, 'simple')
    setMode(w, 'garbage')
    const first = await run(w, 'simple')
    expect(first.status).toBe('broken')
    expect(first.reason).toContain('did not print a JSON list')
    expect(jobFindings(w, 'simple')[0]?.state).toBe('open')
    expect(jobFindings(w, 'simple')).toHaveLength(1)
    const events = () =>
        w.db
            .query<{ n: number }, []>(
                "SELECT COUNT(*) AS n FROM events WHERE action = 'job_broken'",
            )
            .get()?.n
    expect(events()).toBe(1)
    const state = getState(w.db, 'simple', w.app.id)
    expect(state).toMatchObject({
        failures: 1,
        lastStatus: 'broken',
        disabled: false,
    })
    const entry = await loaded(w, 'simple')
    const [plan] = planJobs(w.db, [entry], [w.app], w.ctx.now())
    expect(plan?.due).toBe(false)
    expect(plan?.next?.getTime()).toBe(w.ctx.now().getTime() + 30 * 60_000)
    setMode(w, 'crash')
    await run(w, 'simple')
    expect(events()).toBe(1)
    const third = await run(w, 'simple')
    expect(third.reason).toContain('code 2')
    expect(getState(w.db, 'simple', w.app.id)).toMatchObject({
        failures: 3,
        disabled: true,
    })
    expect(events()).toBe(2)
    const refused = await run(w, 'simple')
    expect(refused.status).toBe('refused')
    expect(refused.reason).toContain('maintain jobs retry simple')
    const out = cli(w.home, ['jobs', 'retry', 'simple'])
    expect(out.code).toBe(0)
    setMode(w, 'green')
    expect((await run(w, 'simple')).status).toBe('green')
    expect(jobFindings(w, 'simple')[0]?.state).toBe('resolved')
})

test('backoff doubles per failure but never passes the job interval', async () => {
    const w = await setup()
    simpleCheck(w)
    const { job } = await loaded(w, 'simple')
    const now = new Date('2026-06-01T10:00:00.000Z')
    const at = (failures: number) =>
        nextRunAt(
            job,
            { lastRun: now.toISOString(), lastStatus: 'broken', failures },
            now,
        ).getTime() - now.getTime()
    expect([at(1), at(2), at(3)]).toEqual([
        30 * 60_000,
        60 * 60_000,
        60 * 60_000,
    ])
    expect(
        nextRunAt(
            job,
            { lastRun: now.toISOString(), lastStatus: 'green', failures: 0 },
            now,
        ).getTime() - now.getTime(),
    ).toBe(3_600_000)
    expect(nextRunAt(job, null, now)).toEqual(now)
})

test('a check that writes into the repository is broken, and the clone is put back', async () => {
    const w = await setup()
    simpleCheck(w)
    setMode(w, 'write')
    const outcome = await run(w, 'simple')
    expect(outcome.status).toBe('broken')
    expect(outcome.reason).toContain('changed files in the repository')
    expect(
        existsSync(join(w.home.path, 'state/jobs', w.app.id, 'intruder.txt')),
    ).toBe(false)
})

test('--dry-run prints the command and runs nothing', async () => {
    const w = await setup()
    simpleCheck(w)
    setMode(w, 'red')
    const outcome = await run(w, 'simple', true)
    expect(outcome.dry?.argv).toEqual(['sh', `${jobsDir(w)}/simple.sh`])
    expect(jobFindings(w, 'simple')).toEqual([])
    expect(listRuns(w.db, 'simple')).toEqual([])
})

test('a job that cannot be found names the broken file instead', async () => {
    const w = await setup()
    writeJob(w, 'oops', 'kind = "check"\nevery = "1h"\nrun = ["x"]\n')
    const out = cli(w.home, ['jobs', 'run', 'oops'])
    expect(out.code).toBe(1)
    expect(out.stderr).toContain('apps or tier is missing')
})

test('a job from a repo is refused until trusted, and again after its file changes', async () => {
    const w = await setup({
        files: {
            '.maintain/jobs/proposed.toml':
                'kind = "check"\nevery = "1h"\nrun = ["sh", "{dir}/proposed.sh"]\n',
            '.maintain/jobs/proposed.sh':
                'echo \'[{"subject":"p","title":"Proposed","severity":"low"}]\'\nexit 1\n',
        },
    })
    let entry = await loaded(w, 'proposed')
    expect(entry.trust).toBe('untrusted')
    const refused = await runJob(w.env, entry, w.app, { manual: true })
    expect(refused).toMatchObject({ status: 'refused' })
    expect(refused.reason).toContain('trust')
    expect(jobFindings(w, 'proposed')).toEqual([])
    expect(listRuns(w.db, 'proposed')).toEqual([])
    trust(w.db, w.app.id, 'proposed', entry.job.hash, w.ctx.now())
    entry = await loaded(w, 'proposed')
    expect(entry.trust).toBe('trusted')
    const outcome = await runJob(w.env, entry, w.app, { manual: true })
    expect(outcome).toMatchObject({ status: 'findings', found: 1 })
    writeFileSync(
        join(w.repo.path, '.maintain/jobs/proposed.toml'),
        'kind = "check"\nevery = "2h"\nrun = ["sh", "{dir}/proposed.sh"]\n',
    )
    entry = await loaded(w, 'proposed')
    expect(entry.trust).toBe('changed')
    expect((await runJob(w.env, entry, w.app, { manual: true })).status).toBe(
        'refused',
    )
    trust(w.db, w.app.id, 'proposed', entry.job.hash, w.ctx.now())
    const mismatch = await runJob(w.env, await loaded(w, 'proposed'), w.app, {
        manual: true,
    })
    expect(mismatch.status).toBe('refused')
    expect(mismatch.reason).toContain('not the one you trusted')
})

test('a repo job cannot reuse the name of one of yours', async () => {
    const w = await setup({
        files: {
            '.maintain/jobs/simple.toml':
                'kind = "check"\nevery = "1h"\nrun = ["x"]\n',
        },
    })
    simpleCheck(w)
    const all = await loadJobs(w.ctx, w.db, w.env.configDir, [w.app])
    expect(all.errors[0]?.message).toContain(
        'already the name of a job of yours',
    )
    expect(all.jobs).toHaveLength(1)
})

test('the jobs phase runs what is due, skips what is not and reports a broken file', async () => {
    const w = await setup()
    writeJob(w, 'oops', 'kind = "nope"\n')
    const { jobsPhase } = await import('../src/jobs/phase.ts')
    const tick = {
        db: w.db,
        ctx: w.ctx,
        home: w.env.home,
        configDir: w.env.configDir,
        detectors: [],
        stop: () => false,
        load: () => ({ load1: 0, cpus: 4 }),
    }
    writeJob(
        w,
        'quick',
        `kind = "check"\napps = ["${w.app.id}"]\nevery = "1h"\nrun = ["true"]\n`,
    )
    const first = await jobsPhase.run(tick)
    expect(first.did.join('\n')).toContain('quick green')
    expect(first.did.join('\n')).toContain('oops.toml')
    expect(
        (await jobsPhase.run(tick)).did.filter((l) => l.includes('quick')),
    ).toEqual([])
    w.clock.at = new Date(w.clock.at.getTime() + 3_600_001)
    expect((await jobsPhase.run(tick)).did.join('\n')).toContain('quick green')
})

const hasBwrap = await sandboxAvailable(realCtx({ quiet: true }))

test.skipIf(!hasBwrap)(
    'a check reaches the network only when its file says network = true',
    async () => {
        const w = await setup()
        w.env.sandbox = true
        const server = Bun.serve({
            port: 0,
            hostname: '127.0.0.1',
            fetch: () => new Response('up'),
        })
        const probe = `fetch('http://127.0.0.1:${server.port}').then(() => { console.log('[{"subject":"net","title":"The network answered","severity":"low"}]'); process.exit(1) }, () => process.exit(0))`
        try {
            for (const network of [false, true]) {
                const name = network ? 'net-on' : 'net-off'
                writeJob(
                    w,
                    name,
                    `kind = "check"\napps = ["${w.app.id}"]\nevery = "1h"\nrun = [${JSON.stringify(process.execPath)}, "-e", ${JSON.stringify(probe)}]\nnetwork = ${network}\n`,
                )
                const outcome = await run(w, name)
                expect(outcome.reason).toBeNull()
                expect(outcome.status).toBe(network ? 'findings' : 'green')
            }
        } finally {
            void server.stop(true)
        }
    },
)

test('a check with a fix goes through the normal fix pipeline and merges alone only when listed in autoMerge', async () => {
    const config = `${VERIFY}[policy]\nmode = "auto"\nautoMerge = ["job/version-sync"]\n`
    const w = await setup({ config })
    writeJob(
        w,
        'version-sync',
        `kind = "check"\napps = ["${w.app.id}"]\nevery = "1h"\nrun = ["sh", "{dir}/sync.sh"]\nfix = ["sh", "-c", "cp latest.txt VERSION"]\nfixPaths = ["VERSION"]\n`,
        {
            'sync.sh': `[ "$(cat VERSION)" = "$(cat latest.txt)" ] && exit 0
echo '[{"subject":"VERSION","title":"VERSION is behind latest.txt","severity":"medium"}]'
exit 1
`,
        },
    )
    await run(w, 'version-sync')
    const [row] = jobFindings(w, 'version-sync')
    expect(row?.fix).toBe('deterministic')
    const result = await attemptFix(w.env, row?.id as string)
    expect(result.status).toBe('merged')
    expect(w.repo.git('show', 'main:VERSION')).toBe('1.0.1')
    await run(w, 'version-sync')
    expect(jobFindings(w, 'version-sync')[0]?.state).toBe('merged')
})

test('without autoMerge the same fix is only proposed', async () => {
    const w = await setup({ config: `${VERIFY}[policy]\nmode = "auto"\n` })
    writeJob(
        w,
        'version-sync',
        `kind = "check"\napps = ["${w.app.id}"]\nevery = "1h"\nrun = ["sh", "{dir}/sync.sh"]\nfix = ["sh", "-c", "cp latest.txt VERSION"]\nfixPaths = ["VERSION"]\n`,
        {
            'sync.sh': `[ "$(cat VERSION)" = "$(cat latest.txt)" ] && exit 0
echo '[{"subject":"VERSION","title":"VERSION is behind latest.txt","severity":"medium"}]'
exit 1
`,
        },
    )
    await run(w, 'version-sync')
    const result = await attemptFix(
        w.env,
        jobFindings(w, 'version-sync')[0]?.id as string,
    )
    expect(result.status).toBe('proposed')
    expect(result.reason).toContain('autoMerge')
})

test('a fix whose check still fails is not merged', async () => {
    const w = await setup({
        config: `${VERIFY}[policy]\nmode = "auto"\nautoMerge = ["job/version-sync"]\n`,
    })
    writeJob(
        w,
        'version-sync',
        `kind = "check"\napps = ["${w.app.id}"]\nevery = "1h"\nrun = ["sh", "{dir}/sync.sh"]\nfix = ["sh", "-c", "echo 1.0.0 > VERSION"]\nfixPaths = ["VERSION"]\n`,
        {
            'sync.sh': `[ "$(cat VERSION)" = "$(cat latest.txt)" ] && exit 0
echo '[{"subject":"VERSION","title":"VERSION is behind latest.txt","severity":"medium"}]'
exit 1
`,
        },
    )
    await run(w, 'version-sync')
    const result = await attemptFix(
        w.env,
        jobFindings(w, 'version-sync')[0]?.id as string,
    )
    expect(result.status).not.toBe('merged')
    expect(w.repo.git('show', 'main:VERSION')).toBe('1.0.0')
})

void getMeta
void setIntent
void rmSync
void checkEligibility
void DEFAULT_POLICY
void PARKED_KEY
void spentThisMonth
