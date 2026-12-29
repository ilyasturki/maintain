import { INSIDE_PORT } from '../src/fix/outside.ts'
import { afterAll, afterEach, beforeAll, expect, test } from 'bun:test'
import { adopt, refreshApp } from '../src/core/online.ts'
import {
    existsSync,
    mkdirSync,
    readFileSync,
    renameSync,
    rmSync,
    writeFileSync,
} from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { getFindingDetail, listFindings } from '../src/api/queries.ts'
import { getFinding, setIntent, transition } from '../src/core/finding.ts'
import { fakeCtx, realCtx } from '../src/core/ctx.ts'
import { getMeta } from '../src/core/meta.ts'
import { nextStep } from '../src/fix/eligibility.ts'
import { DEFAULT_POLICY } from '../src/core/policy.ts'
import { attemptFix } from '../src/fix/index.ts'
import { execCheck, parseOutput } from '../src/jobs/check.ts'
import { nextRunAt, planJobs } from '../src/jobs/due.ts'
import { type LoadedJob, jobByName, loadJobs } from '../src/jobs/load.ts'
import { parseJob } from '../src/jobs/parse.ts'
import { LIMIT_KEY } from '../src/core/allowance.ts'
import { runJob } from '../src/jobs/run.ts'
import { getState, listRuns, trust } from '../src/jobs/store.ts'
import { spentThisMonth } from '../src/review/store.ts'
import { sandboxAvailable } from '../src/fix/sandbox.ts'
import { type World, makeWorld, noLicense } from './fixkit.ts'
import { runCli } from '../src/cli/run.ts'
import { listApps } from '../src/core/registry.ts'
import { GIT_ENV, cli } from './kit.ts'

let world: World | null = null
afterEach(() => {
    world?.cleanup()
    world = null
})

const VERIFY = '[verify]\ncommand = "sh test.sh"\n'

async function setup(
    options: Parameters<typeof makeWorld>[0] = {},
): Promise<World> {
    world = await makeWorld({
        detectors: [noLicense],
        ...options,
        globalConfig: `[fix]\nallowUnsandboxed = true\n${options.globalConfig ?? ''}`,
    })
    world.env.allowUnsandboxed = true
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
  head) git rev-parse --verify -q HEAD > /dev/null || exit 2; exit 0 ;;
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
    setMode(w, 'red')
    expect((await run(w, 'simple')).status).toBe('findings')
    expect(
        existsSync(join(w.home.path, 'state/jobs', w.app.id, 'intruder.txt')),
    ).toBe(false)
})

test('a check can read the commit it runs on', async () => {
    const w = await setup()
    simpleCheck(w)
    setMode(w, 'head')
    expect((await run(w, 'simple')).status).toBe('green')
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
    w.repo.commit('chore: job', {
        '.maintain/jobs/proposed.toml':
            'kind = "check"\nevery = "2h"\nrun = ["sh", "{dir}/proposed.sh"]\n',
    })
    w.repo.git('push', '-q', 'origin', 'HEAD:main')
    await refreshApp(w.db, w.ctx, w.app, 'now')
    entry = await loaded(w, 'proposed')
    expect(entry.trust).toBe('changed')
    expect((await runJob(w.env, entry, w.app, { manual: true })).status).toBe(
        'refused',
    )
    trust(w.db, w.app.id, 'proposed', entry.job.hash, w.ctx.now())
    const read = await loaded(w, 'proposed')
    // What is online moves between the reading and the run.
    w.repo.commit('chore: job again', {
        '.maintain/jobs/proposed.toml':
            'kind = "check"\nevery = "3h"\nrun = ["sh", "{dir}/proposed.sh"]\n',
    })
    w.repo.git('push', '-q', 'origin', 'HEAD:main')
    w.clock.at = new Date(w.clock.at.getTime() + 60_000)
    const mismatch = await runJob(w.env, read, w.app, { manual: true })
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
        `kind = "check"\napps = ["${w.app.id}"]\nevery = "1h"\nrun = ["${process.execPath}", "-e", "0"]\n`,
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

test('a check job on a machine without the sandbox is refused as needing it, not reported broken', async () => {
    const w = await setup({ globalConfig: '[fix]\nallowUnsandboxed = false\n' })
    w.env.allowUnsandboxed = false
    w.env.sandbox = false
    writeJob(
        w,
        'quick',
        `kind = "check"\napps = ["${w.app.id}"]\nevery = "1h"\nrun = ["${process.execPath}", "-e", "0"]\n`,
    )
    const entries = (await loadJobs(w.ctx, w.db, w.env.configDir, [w.app])).jobs
    const result = await runJob(w.env, entries[0] as LoadedJob, w.app, {
        manual: true,
    })
    expect(result.status).toBe('refused')
    expect(result.reason).toContain('needs the sandbox')
})

function startupTool(name: string): string | null {
    try {
        const path =
            readFileSync('/proc/self/environ', 'utf8')
                .split('\0')
                .find((entry) => entry.startsWith('PATH='))
                ?.slice(5) ?? ''
        for (const dir of path.split(':'))
            if (dir && existsSync(join(dir, name))) return join(dir, name)
    } catch {
        return null
    }
    return null
}

const extraDirs = ['bwrap', 'true']
    .map((name) => startupTool(name))
    .filter((found) => found !== null)
    .map((found) => dirname(found))
const guardedPath = process.env.PATH
const toolPath = [guardedPath, ...extraDirs].join(':')
process.env.PATH = toolPath
const hasBwrap = await sandboxAvailable(realCtx({ quiet: true }))
process.env.PATH = guardedPath
beforeAll(() => {
    process.env.PATH = toolPath
})
afterAll(() => {
    process.env.PATH = guardedPath
})

test.skipIf(!hasBwrap)(
    'a check reaches the network only when its file says network = true',
    async () => {
        const w = await setup()
        w.env.sandbox = true
        const probe = `fetch('http://127.0.0.1:${INSIDE_PORT}').then(() => { console.log('[{"subject":"net","title":"The network answered","severity":"low"}]'); process.exit(1) }, () => process.exit(0))`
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
    },
)

test('a check with a fix goes through the normal fix pipeline and merges alone only when listed in autoMerge', async () => {
    const w = await setup({
        config: VERIFY,
        globalConfig: '[policy]\nautoMerge = ["job/version-sync"]\n',
    })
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
    expect(w.online('VERSION')).toBe('1.0.1')
    await run(w, 'version-sync')
    expect(jobFindings(w, 'version-sync')[0]?.state).toBe('merged')
})

test('a fix command can name a script beside the job file with {dir}', async () => {
    const w = await setup({
        config: VERIFY,
        globalConfig: '[policy]\nautoMerge = ["job/version-sync"]\n',
    })
    writeJob(
        w,
        'version-sync',
        `kind = "check"\napps = ["${w.app.id}"]\nevery = "1h"\nrun = ["sh", "{dir}/sync.sh"]\nfix = ["sh", "{dir}/fix.sh"]\nfixPaths = ["VERSION"]\n`,
        {
            'sync.sh': `[ "$(cat VERSION)" = "$(cat latest.txt)" ] && exit 0
echo '[{"subject":"VERSION","title":"VERSION is behind latest.txt","severity":"medium"}]'
exit 1
`,
            'fix.sh': 'cp latest.txt VERSION\n',
        },
    )
    await run(w, 'version-sync')
    const [row] = jobFindings(w, 'version-sync')
    const result = await attemptFix(w.env, row?.id as string)
    expect(result.status).toBe('merged')
    expect(w.online('VERSION')).toBe('1.0.1')
})

test('without autoMerge the same fix is only proposed', async () => {
    const w = await setup({
        config: `${VERIFY}[policy]\nmode = "auto"\n`,
        globalConfig: '[policy]\nautoMerge = []\n',
    })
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
        config: VERIFY,
        globalConfig: '[policy]\nautoMerge = ["job/version-sync"]\n',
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
    expect(w.online('VERSION')).toBe('1.0.0')
})

void getMeta
void setIntent
void rmSync
void DEFAULT_POLICY

void spentThisMonth

const REVIEW_DIR = join(import.meta.dirname, 'fixtures/review')
const reviewFile = (path: string): string =>
    readFileSync(join(REVIEW_DIR, path), 'utf8')
const SERVER = reviewFile('repo/src/server.ts')
const AGENT_FILES = Object.fromEntries(
    [
        'README.md',
        'package.json',
        'src/store.ts',
        'src/format.ts',
        'src/server.ts',
    ].map((path) => [path, reviewFile(`repo/${path}`)]),
)
const QUESTION = 'Every route that changes data checks who is asking.'

async function agentWorld(config = ''): Promise<World> {
    const w = await setup({ files: AGENT_FILES, config: VERIFY })
    if (config) {
        mkdirSync(join(w.home.path, 'config'), { recursive: true })
        writeFileSync(join(w.home.path, 'config', 'config.toml'), config)
    }
    writeJob(
        w,
        'auth',
        `kind = "agent"\napps = ["${w.app.id}"]\nevery = "1d"\nprompt = "auth.md"\npaths = ["src/**"]\nbudgetUsdPerRun = 0.5\n`,
        { 'auth.md': QUESTION },
    )
    return w
}

function lineOf(text: string): number {
    return SERVER.split('\n').findIndex((l) => l.includes(text)) + 1
}

function agentItem(
    over: Record<string, unknown> = {},
): Record<string, unknown> {
    const n = lineOf("url.pathname === '/admin/notes'")
    return {
        title: 'Anyone can clear every note',
        why: 'The route deletes data and never checks the caller.',
        file: 'src/server.ts',
        lineStart: n,
        lineEnd: n,
        quote: SERVER.split('\n')[n - 1],
        severity: 'high',
        ...over,
    }
}

function agentAnswer(
    w: World,
    items: Record<string, unknown>[],
    cost = 0.2,
): void {
    const body = {
        ...JSON.parse(reviewFile('security.json')),
        total_cost_usd: cost,
        structured_output: { items },
    }
    writeFileSync(join(w.stub.dir, 'jobs.json'), JSON.stringify(body))
    w.stub.mode('jobs')
}

test('an agent job keeps the remarks that are in the code and counts the ones it drops', async () => {
    const w = await agentWorld()
    agentAnswer(w, [
        agentItem(),
        agentItem({ title: 'Same again' }),
        agentItem({ quote: 'this line does not exist anywhere' }),
        agentItem({
            file: 'README.md',
            lineStart: 3,
            lineEnd: 3,
            quote: 'A tiny notes service over HTTP, built on Bun.',
        }),
        agentItem({ file: 'src/ghost.ts' }),
        agentItem({
            severity: 'low',
            title: 'Other',
            lineStart: 1,
            lineEnd: 1,
            quote: 'x',
        }),
    ])
    const outcome = await run(w, 'auth')
    expect(outcome.reason).toBeNull()
    expect(outcome.status).toBe('findings')
    expect(outcome.found).toBe(1)
    expect(outcome.drops).toMatchObject({
        repeat: 1,
        scope: 1,
        quote: 2,
        file: 1,
    })
    expect(outcome.dropped).toBe(5)
    expect(outcome.costUsd).toBeCloseTo(0.2)
    const [row] = jobFindings(w, 'auth')
    expect(row).toMatchObject({ state: 'open', fix: 'agent', severity: 'high' })
    const stored = getFinding(w.db, row?.id as string)
    expect(stored?.kind).toBe('agent')
    expect(stored?.detail).toContain('From your job auth.')
    expect(stored?.evidence).toMatchObject({
        job: 'auth',
        promptHash: expect.stringMatching(/^[0-9a-f]{64}$/),
    })
    const [stored1] = listRuns(w.db, 'auth')
    expect(stored1).toMatchObject({ status: 'findings', found: 1, dropped: 5 })
    expect(stored1?.promptHash).toHaveLength(64)
    expect(stored1?.costUsd).toBeCloseTo(0.2)
    expect(readFileSync(join(w.stub.dir, 'last-args'), 'utf8')).toContain(
        '--model sonnet',
    )
})

test('a finding of an agent job waits for the owner and is never fixed alone', async () => {
    const w = await agentWorld()
    agentAnswer(w, [agentItem()])
    await run(w, 'auth')
    const finding = getFinding(w.db, jobFindings(w, 'auth')[0]?.id as string)
    if (!finding) throw new Error('no finding')
    const next = (force: boolean) =>
        nextStep(
            w.db,
            w.ctx.now(),
            w.app,
            finding,
            { ...DEFAULT_POLICY, mode: 'auto', autoMerge: ['job/auth'] },
            { perDay: 5, perApp: 5 } as never,
            { force },
        )
    expect(next(false)).toMatchObject({ will: 'never' })
    expect(next(true)).toMatchObject({ will: 'run' })
    const queued = await import('../src/fix/queue.ts')
    const result = await queued.processQueue(w.env.ctx, w.env)
    expect(result.attempts).toEqual([])
})

test('a dismissed remark stays dismissed when the agent says it again', async () => {
    const w = await agentWorld()
    agentAnswer(w, [agentItem()])
    await run(w, 'auth')
    const id = jobFindings(w, 'auth')[0]?.id as string
    transition(w.db, id, 'dismissed', { actor: 'user', now: w.ctx.now() })
    const again = await run(w, 'auth')
    expect(again.found).toBe(0)
    expect(again.drops).toMatchObject({ dismissed: 1 })
    expect(jobFindings(w, 'auth')).toHaveLength(1)
    expect(jobFindings(w, 'auth')[0]?.state).toBe('dismissed')
})

test('a usage limit parks agents until the reset, and the month budget is shared with reviews', async () => {
    const w = await agentWorld('[review]\nbudgetUsdPerMonth = 0.25\n')
    w.stub.mode('limit')
    const limited = await run(w, 'auth')
    expect(limited.status).toBe('limited')
    expect(getMeta(w.db, LIMIT_KEY)).toBeTruthy()
    expect((await run(w, 'auth')).reason).toContain('parked')
    w.db.query('DELETE FROM meta WHERE key = ?').run(LIMIT_KEY)
    agentAnswer(w, [agentItem()], 0.3)
    expect((await run(w, 'auth')).status).toBe('findings')
    expect(spentThisMonth(w.db, w.ctx.now())).toBeCloseTo(0.3)
    const spent = await run(w, 'auth')
    expect(spent.status).toBe('refused')
    expect(spent.reason).toContain('monthly budget')
})

test('--dry-run shows the prompt and what the agent would be given, and starts no agent', async () => {
    const w = await agentWorld()
    const outcome = await run(w, 'auth', true)
    expect(outcome.dry?.prompt).toContain(QUESTION)
    expect(outcome.dry?.prompt).toContain('data')
    expect(outcome.dry?.dossier).toContain('src/server.ts')
    expect(existsSync(join(w.stub.dir, 'last-args'))).toBe(false)
    expect(listRuns(w.db, 'auth')).toEqual([])
})

test('the prompt file is part of what identifies an agent job', async () => {
    const w = await agentWorld()
    const before = (await loaded(w, 'auth')).job.hash
    writeFileSync(join(jobsDir(w), 'auth.md'), `${QUESTION} Also admin.`)
    writeFileSync(
        join(w.home.path, 'config/maintain/jobs', 'auth.md'),
        `${QUESTION} Also admin.`,
    )
    expect((await loaded(w, 'auth')).job.hash).not.toBe(before)
})

test('the jobs command lists, writes templates, lints, trusts and shows jobs in due and watchers', async () => {
    const w = await setup({
        files: {
            '.maintain/jobs/proposed.toml':
                'kind = "check"\nevery = "1h"\nrun = ["true"]\n',
        },
    })
    writeJob(
        w,
        'quick',
        `kind = "check"\napps = ["${w.app.id}"]\nevery = "1h"\nrun = ["true"]\n`,
    )
    const empty = cli(w.home, ['jobs', '--json'])
    const listed = JSON.parse(empty.stdout) as {
        jobs: { name: string; kind: string; trust: string; result: string }[]
    }
    expect(listed.jobs.map((j) => [j.name, j.kind, j.trust])).toEqual([
        ['proposed', 'check', 'untrusted'],
        ['quick', 'check', 'owner'],
    ])
    expect(cli(w.home, ['jobs']).stdout).toContain(
        `maintain jobs trust ${w.app.id} proposed`,
    )
    const dry = cli(w.home, ['jobs', 'run', 'quick', '--dry-run'])
    expect(dry.code).toBe(0)
    expect(dry.stdout).toContain('true')
    expect(listRuns(w.db, 'quick')).toEqual([])
    const trusted = cli(w.home, ['jobs', 'trust', w.app.id, 'proposed'])
    expect(trusted.code).toBe(0)
    expect(
        (
            JSON.parse(cli(w.home, ['jobs', '--json']).stdout) as {
                jobs: { name: string; trust: string }[]
            }
        ).jobs.find((j) => j.name === 'proposed')?.trust,
    ).toBe('trusted')
    const made = cli(w.home, ['jobs', 'new', 'check', 'fresh'])
    expect(made.code).toBe(0)
    const text = readFileSync(
        join(w.home.path, 'config/maintain/jobs/fresh.toml'),
        'utf8',
    )
    for (const key of [
        'kind',
        'apps',
        'every',
        'run',
        'cwd',
        'timeout',
        'network',
        'fix',
        'fixPaths',
    ])
        expect(text).toContain(`${key} =`)
    expect(text).not.toContain('#')
    expect(cli(w.home, ['jobs', 'lint', 'fresh']).code).toBe(0)
    expect(cli(w.home, ['jobs', 'new', 'check', 'fresh']).code).toBe(1)
    const agent = cli(w.home, ['jobs', 'new', 'agent', 'looker'])
    expect(agent.code).toBe(0)
    expect(
        existsSync(join(w.home.path, 'config/maintain/jobs/looker.md')),
    ).toBe(true)
    expect(cli(w.home, ['jobs', 'lint', 'looker']).code).toBe(0)
    const bad = join(w.home.path, 'bad.toml')
    writeFileSync(
        bad,
        'kind = "check"\napps = ["a"]\nevery = "1h"\nrun = ["x"]\ncolour = 1\n',
    )
    const lint = cli(w.home, ['jobs', 'lint', bad])
    expect(lint.code).toBe(1)
    expect(lint.stdout + lint.stderr).toContain('unknown key colour')
    const due = JSON.parse(cli(w.home, ['due', '--json']).stdout) as {
        jobs: { job: string }[]
    }
    expect(due.jobs.map((j) => j.job)).toContain('quick')
    const watchers = JSON.parse(cli(w.home, ['watchers', '--json']).stdout) as {
        jobs: { name: string }[]
    }
    expect(watchers.jobs.map((j) => j.name)).toContain('quick')
})

test('what your own jobs find is listed like any other finding', async () => {
    const w = await agentWorld()
    simpleCheck(w)
    setMode(w, 'red')
    await run(w, 'simple')
    agentAnswer(w, [agentItem()])
    await run(w, 'auth')
    const mine = listFindings(w.db, { state: 'all' }).filter(
        (f) => f.watcher === 'jobs',
    )
    expect(mine.map((f) => f.title)).toContain('Anyone can clear every note')
    expect(mine).toHaveLength(2)
    for (const f of mine)
        expect(getFindingDetail(w.db, f.id)?.detail).toContain('From your job')
})

const quick = (w: World): void =>
    writeJob(
        w,
        'quick',
        `kind = "check"\napps = ["${w.app.id}"]\nevery = "1h"\nrun = ["true"]\n`,
    )

test('the built program changes nothing either for the plan of a job', async () => {
    const w = await setup()
    quick(w)
    const events = () =>
        w.db.query<{ n: number }, []>('SELECT COUNT(*) AS n FROM events').get()
    const [apps, before] = [listApps(w.db), events()]
    let said = ''
    const code = await runCli(['jobs', 'run', 'quick', '--dry-run'], {
        env: { ...process.env, ...w.home.env, ...GIT_ENV },
        ctx: realCtx({ quiet: true }),
        out: (text) => (said += text),
        err: (text) => (said += text),
        color: false,
        version: 'test',
        sourceDir: '/$bunfs/root',
    })
    expect(said).toContain('true')
    expect(code).toBe(0)
    expect(listApps(w.db)).toEqual(apps)
    expect(events()).toEqual(before)
})

test('from its source, a job started without --live is a dry run that did not fail', async () => {
    const w = await setup()
    quick(w)
    const ran = Bun.spawnSync(
        [
            'bun',
            resolve(import.meta.dirname, '../src/cli.ts'),
            'jobs',
            'run',
            'quick',
        ],
        { env: { ...process.env, ...w.home.env, ...GIT_ENV } },
    )
    expect(ran.stdout.toString()).toContain('This is a dry run')
    expect(ran.exitCode).toBe(0)
    expect(listRuns(w.db, 'quick')).toEqual([])
})

test('with nothing online in reach, the plan of a job is read from the last copy', async () => {
    const w = await setup()
    quick(w)
    const adopted = await adopt(w.db, w.ctx, w.env.home, w.app)
    expect(adopted?.path).not.toBe(w.app.path)
    renameSync(w.repo.remotePath as string, `${w.repo.remotePath}.away`)
    const dry = cli(w.home, ['jobs', 'run', 'quick', '--dry-run'])
    expect(dry.stdout + dry.stderr).toContain('true')
    expect(dry.code).toBe(0)
    expect(listApps(w.db)[0]?.path).toBe(adopted?.path as string)
})
