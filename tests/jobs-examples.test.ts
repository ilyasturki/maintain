import { afterEach, expect, test } from 'bun:test'
import {
    cpSync,
    existsSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    readdirSync,
    rmSync,
    writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parseOutput } from '../src/jobs/check.ts'
import { jobByName, loadJobs } from '../src/jobs/load.ts'
import { parseJob } from '../src/jobs/parse.ts'
import { runJob } from '../src/jobs/run.ts'
import { type World, makeWorld, noLicense } from './fixkit.ts'

const EXAMPLES = join(import.meta.dirname, '../examples/jobs')
const dirs: string[] = []
let world: World | null = null
afterEach(() => {
    for (const dir of dirs.splice(0))
        rmSync(dir, { recursive: true, force: true })
    world?.cleanup()
    world = null
})

const scratch = (): string => {
    const dir = mkdtempSync(join(tmpdir(), 'maintain-example-'))
    dirs.push(dir)
    return dir
}

async function sh(script: string, cwd: string, env: Record<string, string>) {
    const proc = Bun.spawn(['sh', script], {
        cwd,
        env: { PATH: process.env.PATH ?? '', ...env },
        stdout: 'pipe',
        stderr: 'pipe',
    })
    const [out, err, code] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
    ])
    return { code, out, err }
}

test('every example is a valid job file and names the files it needs', () => {
    const tomls = readdirSync(EXAMPLES).filter((f) => f.endsWith('.toml'))
    expect(tomls.toSorted()).toEqual([
        'auth-on-routes.toml',
        'http-up.toml',
        'todo-budget.toml',
    ])
    for (const name of tomls) {
        const job = parseJob({
            file: join(EXAMPLES, name),
            text: readFileSync(join(EXAMPLES, name), 'utf8'),
            source: 'global',
        })
        if (job.kind === 'agent')
            expect(existsSync(join(EXAMPLES, job.prompt))).toBe(true)
        else
            for (const arg of job.run)
                if (arg.startsWith('{dir}/'))
                    expect(existsSync(join(EXAMPLES, arg.slice(6)))).toBe(true)
    }
})

test('todo-budget stores a baseline, stays green while the count falls and reports growth', async () => {
    const repo = scratch()
    const state = scratch()
    const script = join(EXAMPLES, 'todo-budget.sh')
    writeFileSync(
        join(repo, 'a.ts'),
        '// TODO one\n// FIXME two\nconst x = 1\n',
    )
    mkdirSync(join(repo, 'node_modules'))
    writeFileSync(join(repo, 'node_modules/dep.js'), '// TODO ignored\n')
    expect(await sh(script, repo, { MAINTAIN_STATE: state })).toMatchObject({
        code: 0,
    })
    expect(readFileSync(join(state, 'todo-count'), 'utf8').trim()).toBe('2')
    writeFileSync(join(repo, 'a.ts'), '// TODO one\n')
    expect((await sh(script, repo, { MAINTAIN_STATE: state })).code).toBe(0)
    expect(readFileSync(join(state, 'todo-count'), 'utf8').trim()).toBe('1')
    writeFileSync(join(repo, 'b.ts'), '// TODO two\n// TODO three\n')
    const grown = await sh(script, repo, { MAINTAIN_STATE: state })
    expect(grown.code).toBe(1)
    const parsed = parseOutput(grown.out)
    expect(parsed.status).toBe('findings')
    expect(grown.out).toContain('grew from 1 to 3')
})

test('todo-budget runs as a job: green on the first run, the baseline kept between runs', async () => {
    world = await makeWorld({
        detectors: [noLicense],
        files: { 'a.ts': '// TODO one\n' },
    })
    const w = world
    const jobs = join(w.home.path, 'config/jobs')
    mkdirSync(jobs, { recursive: true })
    for (const file of ['todo-budget.toml', 'todo-budget.sh'])
        cpSync(join(EXAMPLES, file), join(jobs, file))
    writeFileSync(
        join(jobs, 'todo-budget.toml'),
        readFileSync(join(jobs, 'todo-budget.toml'), 'utf8').replace(
            '"shop"',
            JSON.stringify(w.app.id),
        ),
    )
    const all = await loadJobs(w.ctx, w.db, w.env.configDir, [w.app])
    const entry = jobByName(all, 'todo-budget', w.app.id)
    if (!entry) throw new Error(JSON.stringify(all.errors))
    const first = await runJob(w.env, entry, w.app, { manual: true })
    expect(first).toMatchObject({ status: 'green', reason: null })
    expect((await runJob(w.env, entry, w.app, { manual: true })).status).toBe(
        'green',
    )
})

const FAKE_CURL = `#!/bin/sh
for url; do :; done
case "$url" in
  */broken) printf 500 ;;
  */expired) echo "SSL certificate problem: certificate has expired" >&2; exit 60 ;;
  */down) echo "Failed to connect to the host" >&2; exit 7 ;;
  *) printf 200 ;;
esac
`

test('http-up reports urls that fail or answer wrongly and stays green otherwise', async () => {
    const dir = scratch()
    const bin = join(dir, 'bin')
    mkdirSync(bin)
    writeFileSync(join(bin, 'curl'), FAKE_CURL, { mode: 0o755 })
    cpSync(join(EXAMPLES, 'http-up.sh'), join(dir, 'http-up.sh'))
    const env = { PATH: `${bin}:${process.env.PATH ?? ''}`, TMPDIR: dir }
    writeFileSync(
        join(dir, 'http-up.urls'),
        'https://example.com/\n\nhttps://example.com/health\n',
    )
    expect(await sh(join(dir, 'http-up.sh'), dir, env)).toMatchObject({
        code: 0,
        out: '',
    })
    writeFileSync(
        join(dir, 'http-up.urls'),
        'https://a.example.com/\nhttps://a.example.com/broken\nhttps://a.example.com/expired\nhttps://a.example.com/down\n',
    )
    const result = await sh(join(dir, 'http-up.sh'), dir, env)
    expect(result.code).toBe(1)
    const parsed = parseOutput(result.out)
    expect(parsed.status).toBe('findings')
    expect(result.out).toContain('it answered 500 instead of 200')
    expect(result.out).toContain('its certificate is not valid')
    expect(result.out).toContain('it did not answer')
    expect(result.out).not.toContain('https://a.example.com/ is down')
    expect(parsed.status === 'findings' && parsed.findings).toHaveLength(3)
})

test('auth-on-routes runs as an agent job with its prompt file and keeps a grounded remark', async () => {
    const reviewDir = join(import.meta.dirname, 'fixtures/review')
    const server = readFileSync(join(reviewDir, 'repo/src/server.ts'), 'utf8')
    world = await makeWorld({
        detectors: [noLicense],
        files: Object.fromEntries(
            [
                'package.json',
                'src/store.ts',
                'src/format.ts',
                'src/server.ts',
            ].map((path) => [
                path,
                readFileSync(join(reviewDir, 'repo', path), 'utf8'),
            ]),
        ),
    })
    const w = world
    const jobs = join(w.home.path, 'config/jobs')
    mkdirSync(jobs, { recursive: true })
    cpSync(join(EXAMPLES, 'auth-on-routes.md'), join(jobs, 'auth-on-routes.md'))
    writeFileSync(
        join(jobs, 'auth-on-routes.toml'),
        readFileSync(join(EXAMPLES, 'auth-on-routes.toml'), 'utf8').replace(
            '"shop"',
            JSON.stringify(w.app.id),
        ),
    )
    const lines = server.split('\n')
    const n = lines.findIndex((l) => l.includes("'/admin/notes'")) + 1
    writeFileSync(
        join(w.stub.dir, 'jobs.json'),
        JSON.stringify({
            ...JSON.parse(
                readFileSync(join(reviewDir, 'security.json'), 'utf8'),
            ),
            total_cost_usd: 0.3,
            structured_output: {
                items: [
                    {
                        title: 'Anyone can clear every note',
                        why: 'The delete route never checks the caller.',
                        file: 'src/server.ts',
                        lineStart: n,
                        lineEnd: n,
                        quote: lines[n - 1],
                        severity: 'high',
                    },
                ],
            },
        }),
    )
    w.stub.mode('jobs')
    const all = await loadJobs(w.ctx, w.db, w.env.configDir, [w.app])
    const entry = jobByName(all, 'auth-on-routes', w.app.id)
    if (!entry) throw new Error(JSON.stringify(all.errors))
    const dry = await runJob(w.env, entry, w.app, { dryRun: true })
    expect(dry.dry?.prompt).toContain(
        'Every route that changes data checks who is asking.',
    )
    const outcome = await runJob(w.env, entry, w.app, { manual: true })
    expect(outcome).toMatchObject({ status: 'findings', found: 1 })
    expect(outcome.costUsd).toBeCloseTo(0.3)
})
