import { afterEach, expect, test } from 'bun:test'
import {
    existsSync,
    mkdirSync,
    readFileSync,
    rmSync,
    writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import type { Change, Home, Project } from '../src/api/product.ts'
import { isPlain } from '../src/api/sentences.ts'
import { startServer } from '../src/api/server.ts'
import { parkAi, recordAllowance } from '../src/core/allowance.ts'
import { insertAttempt, listAttempts } from '../src/core/attempts.ts'
import { askQuestion, createRequest, getChange } from '../src/core/changes.ts'
import { realCtx } from '../src/core/ctx.ts'
import { openDb } from '../src/core/db.ts'
import { getFinding } from '../src/core/finding.ts'
import { setMeta } from '../src/core/meta.ts'
import { listApps, setFreedom } from '../src/core/registry.ts'
import type { FindingState, Intent } from '../src/core/types.ts'
import { SCANS_WAITING_KEY } from '../src/daemon/scan-phase.ts'
import { DETECTORS } from '../src/detectors/index.ts'
import { attemptFix } from '../src/fix/attempt.ts'
import { acquireLock } from '../src/fix/lock.ts'
import { startAgentRun } from '../src/agent/record.ts'
import { runReview } from '../src/review/run.ts'
import { jobSchedule } from '../src/review/schedule.ts'
import { processQueue } from '../src/fix/queue.ts'
import { VERSION_RECIPE, makeWorld, noLicense, staleVersion } from './fixkit.ts'
import { holdDaemon, makeHome, makeRepo } from './kit.ts'
import { type SeedAttempt, type SeedFinding, seedDb } from './seed.ts'
import { stubEngine, until } from './stub-engine.ts'

const cleanups: (() => unknown)[] = []
afterEach(async () => {
    for (const clean of cleanups.splice(0).toReversed()) await clean()
})

const NOW = new Date('2026-03-10T12:00:00.000Z')
const HOUR = 3_600_000
const at = (hours: number): string =>
    new Date(NOW.getTime() + hours * HOUR).toISOString()

const change: SeedFinding = {
    app: 'lunchbox',
    subject: 'change',
    title: 'The menu page is broken',
    watcher: 'ci',
    fix: 'agent',
}

const failedAttempt: SeedAttempt = {
    n: 1,
    startedAt: at(-3),
    finishedAt: at(-2),
    outcome: 'agent_failed',
    how: 'agent',
}

const merged = {
    state: 'merged' as FindingState,
    mergedSha: 'abc',
    mergedAt: at(-4),
    branch: 'b',
}

const STATES: Record<string, Partial<SeedFinding>> = {
    planned: {},
    'asked again': { intent: 'fix' as Intent, attempts: [failedAttempt] },
    working: { state: 'fixing' },
    question: { state: 'needs_you' },
    ready: { state: 'proposed', branch: 'b' },
    'going online': { state: 'proposed', branch: 'b', intent: 'approve' },
    online: merged,
    undoing: { ...merged, intent: 'undo' },
    failed: { attempts: [failedAttempt] },
    undone: { state: 'reverted' },
    refused: { state: 'dismissed' },
    tried: { state: 'gave_up', attempts: [failedAttempt] },
}

const CONDITIONS = [
    'nothing in the way',
    'all paused',
    'app paused',
    'limit reached',
    'limit with no reset time',
    'allowed share reached',
    'signed out',
    'tries used up',
    'day’s amount spent',
    'no job',
] as const
type Condition = (typeof CONDITIONS)[number]

// Attempts on another app that use up the day, counted from two hours ago.
function usedDay(condition: Condition): SeedFinding[] {
    const spent: SeedAttempt[] =
        condition === 'tries used up' ?
            Array.from({ length: 60 }, (_, i) => ({
                n: i + 1,
                startedAt: at(-2),
                finishedAt: at(-2),
                outcome: 'agent_failed' as const,
                how: 'agent' as const,
            }))
        : condition === 'day’s amount spent' ?
            [{ ...failedAttempt, startedAt: at(-2), costUsd: 12 }]
        :   []
    return spent.length === 0 ?
            []
        :   [
                {
                    app: 'fern',
                    subject: 'spent',
                    fix: 'agent',
                    state: 'dismissed',
                    attempts: spent,
                },
            ]
}

function world(state: string, condition: Condition) {
    const home = makeHome()
    cleanups.push(() => home.cleanup())
    const dir = home.env.MAINTAIN_HOME as string
    const configDir = home.env.XDG_CONFIG_HOME as string
    mkdirSync(configDir, { recursive: true })
    writeFileSync(
        join(configDir, 'config.toml'),
        '[fix]\nallowUnsandboxed = true\n',
    )
    holdDaemon(dir)
    const db = openDb(':memory:')
    cleanups.push(() => db.close())
    const folder = (name: string): string => {
        const path = join(dir, 'theirs', name)
        mkdirSync(path, { recursive: true })
        return path
    }
    const [id] = seedDb(db, {
        apps: [
            {
                id: 'lunchbox',
                name: 'Lunchbox',
                mode: 'propose',
                path: folder('lunchbox'),
            },
            { id: 'fern', name: 'Fern', path: folder('fern') },
        ],
        findings: [{ ...change, ...STATES[state] }, ...usedDay(condition)],
        runs: [{ app: 'lunchbox', watcher: 'ci', finishedAt: at(-1) }],
    }) as [string]
    if (condition !== 'no job')
        db.query("UPDATE apps SET focus = 'fix' WHERE id = 'lunchbox'").run()
    if (state === 'question')
        askQuestion(db, id, 'Which colour?', ['Red', 'Blue'], NOW)
    if (state === 'working') {
        const lock = acquireLock(join(dir, 'work', 'lunchbox.lock'), NOW)
        cleanups.push(() => lock?.release())
    }
    if (condition === 'all paused')
        db.query("INSERT INTO meta (key, value) VALUES ('paused', '1')").run()
    if (condition === 'app paused')
        db.query("UPDATE apps SET paused = 1 WHERE id = 'lunchbox'").run()
    if (condition === 'limit reached') parkAi(db, at(3), NOW)
    if (condition === 'limit with no reset time') parkAi(db, null, NOW)
    if (condition === 'allowed share reached')
        recordAllowance(db, {
            engine: 'claude',
            span: 'week',
            usedPercent: 70,
            spentUsd: null,
            resetsAt: at(72),
            readAt: NOW.toISOString(),
        })
    const clock = { at: NOW }
    const ctx = { ...realCtx({ quiet: true }), now: () => clock.at }
    const engine = stubEngine(
        condition === 'signed out' ? { signedIn: false } : {},
    )
    const server = startServer({
        env: {
            db,
            ctx,
            configDir,
            home: dir,
            version: '1',
            engine,
            runner: { nudge: () => {}, working: () => [] },
        },
        port: 0,
        host: '127.0.0.1',
        uiDir: null,
        token: null,
    })
    cleanups.push(() => server.stop(true))
    const get = async <T>(path: string): Promise<T> =>
        (await (
            await fetch(`http://127.0.0.1:${server.port}/api${path}`)
        ).json()) as T

    // What the queue really does with the change at a given time.
    const takes = async (time: Date): Promise<boolean> => {
        clock.at = time
        const result = await processQueue(ctx, {
            db,
            home: dir,
            configDir,
            detectors: DETECTORS,
            engine,
        })
        return (
            result.attempts.some(
                (a) => a.findingId === id && a.status !== 'skipped',
            )
            || result.intents.some(
                (i) => i.findingId === id && i.attempt !== 'skipped',
            )
        )
    }
    const lift = (): void => {
        db.query("DELETE FROM meta WHERE key = 'paused'").run()
        db.query('UPDATE apps SET paused = 0').run()
        db.query('DELETE FROM allowance').run()
        engine.status = stubEngine().status
    }
    const send = (path: string, body?: unknown): Promise<Response> => {
        const base = `http://127.0.0.1:${server.port}`
        return fetch(`${base}/api${path}`, {
            method: 'POST',
            headers: { 'x-maintain': '1', origin: base },
            body: body === undefined ? undefined : JSON.stringify(body),
        })
    }
    const status = async (path: string): Promise<number> =>
        (await fetch(`http://127.0.0.1:${server.port}/api${path}`)).status
    return { id, db, get, send, status, takes, lift }
}

const paused = (c: Condition) => c === 'all paused' || c === 'app paused'
const orders = new Set(['going online', 'undoing'])

// Every sentence of an answer, the technical part of a change aside.
function sentences(value: unknown): string[] {
    if (typeof value === 'string') return [value]
    if (Array.isArray(value)) return value.flatMap(sentences)
    if (!value || typeof value !== 'object') return []
    return Object.entries(value).flatMap(([key, v]) =>
        ['technical', 'path', 'picture', 'url', 'command'].includes(key) ?
            []
        :   sentences(v),
    )
}

test.each(
    Object.keys(STATES).flatMap((state) =>
        CONDITIONS.map((condition) => [state, condition] as const),
    ),
)(
    'a change %s, %s: no sentence announces what the queue would not do',
    async (state, condition) => {
        const w = world(state, condition)
        const home = await w.get<Home>('/home')
        const project = await w.get<Project>('/projects/lunchbox')
        const shown = await w.get<Change>(`/changes/${w.id}`)
        const card = home.apps.find((app) => app.id === 'lunchbox')
        const said = sentences([home, project, shown])
        expect(said.filter((text) => !isPlain(text))).toEqual([])

        const promises: (string | null)[] = []
        if (/try again by itself/.test(shown.failure?.next ?? ''))
            promises.push(shown.failure?.retryAt ?? null)
        for (const next of [home.status.next, project.next])
            if (next?.sentence.startsWith('Next for Lunchbox'))
                promises.push(next.at)
        if (card?.line.startsWith('Next: ')) promises.push(null)

        if (paused(condition) || condition === 'no job')
            expect(promises).toEqual([])
        if (condition === 'signed out') expect(promises).toEqual([])
        if (paused(condition) && !orders.has(state)) {
            expect(card?.line).toBe('Paused by you')
        }
        if (orders.has(state) && condition !== 'no job')
            expect(home.status.now.map((item) => item.changeId)).toEqual([w.id])
        if (condition === 'signed out' && state === 'planned') {
            expect(home.status.sentence).toStartWith('Sign in to Claude')
            expect(card?.line).toBe('Waits until you sign in to Claude')
        }
        const held: Partial<Record<Condition, RegExp>> = {
            'tries used up': /tries are used up, goes on tomorrow at 10:00/,
            'day’s amount spent':
                /amount for Claude is spent, goes on tomorrow at 10:00/,
            'limit reached': /reached its limit, goes on at 15:00/,
            'limit with no reset time':
                /reached its limit, goes on as soon as it can/,
            'allowed share reached':
                /reached the 60% you allow, goes on Friday at 12:00/,
        }
        const words = held[condition]
        if (words && state === 'planned') {
            expect(home.status.sentence).toMatch(words)
            expect(card?.line).toMatch(words)
        }
        if (condition === 'limit with no reset time')
            expect(home.ai.resetsAt).toBeNull()

        // Whatever stands in the way is said by every page, with nothing promised before it.
        const says = shown.next ?? ''
        if (condition === 'all paused') {
            expect(home.status.head).toBe('Paused by you.')
            expect(project.says).toBe('It goes on once you resume.')
            if (state === 'planned') expect(says).toContain('once you resume')
        }
        if (condition === 'app paused') {
            expect(project.says).toStartWith('Paused by you')
            if (state === 'planned')
                expect(says).toContain('once its app is no longer paused')
        }
        if (condition === 'signed out') {
            expect(home.status.head).toBe('Claude is not connected.')
            expect(home.status.sentence).not.toMatch(/install/i)
            if (state === 'planned') {
                expect(project.says).toBe('Waits until you sign in to Claude.')
                expect(says).toContain('once you sign in to Claude')
            }
        }
        if (words && state === 'planned')
            for (const text of [project.says, says]) expect(text).toMatch(words)
        if (/reset|limit|share/.test(condition)) {
            expect(home.status.head).toStartWith('Claude is stopped')
            if (state === 'refused')
                expect(project.says).toMatch(/Claude reached/)
        }
        if (shown.state !== 'planned') expect(shown.next).toBeNull()
        if (condition === 'no job' && state === 'planned')
            expect(says).toBe('It waits until you choose a job for the app.')

        const coming = project.coming.some((c) => c.id === w.id)
        const now = await w.takes(NOW)
        if (condition === 'no job' && !orders.has(state)) {
            expect(now).toBe(false)
            expect(coming).toBe(false)
        }
        if (orders.has(state)) expect(now).toBe(true)
        if (card?.line === 'Nothing to do right now') expect(now).toBe(false)
        if (/in a moment/.test(says)) expect(now).toBe(true)
        let taken = now
        for (const time of new Set(promises))
            if (time === null) {
                if (condition !== 'limit with no reset time')
                    expect(now).toBe(true)
            } else {
                expect(await w.takes(new Date(Date.parse(time) + 1000))).toBe(
                    true,
                )
                taken = true
            }
        // Listed as coming means taken once nothing stands in the way.
        if (coming && !taken) {
            w.lift()
            expect(await w.takes(new Date(at(8 * 24)))).toBe(true)
        }
    },
)

test('what the owner typed does not use up the tries of the agent’s own work', async () => {
    const w = world('planned', 'nothing in the way')
    const typed = createRequest(w.db, 'fern', 'Add search', new Date(at(-3)))
    for (let n = 1; n <= 20; n++)
        insertAttempt(w.db, {
            ...failedAttempt,
            n,
            findingId: typed,
            startedAt: at(-2),
        })
    w.db
        .query("UPDATE findings SET state = 'dismissed' WHERE id = ?")
        .run(typed)
    expect(await w.takes(NOW)).toBe(true)
})

test('a change online for more than 7 days can no longer be undone', async () => {
    const w = world('online', 'nothing in the way')
    w.db
        .query('UPDATE findings SET merged_at = ? WHERE id = ?')
        .run(at(-8 * 24), w.id)
    expect((await w.get<Change>(`/changes/${w.id}`)).canUndo).toBe(false)
    expect((await w.send(`/changes/${w.id}/undo`)).status).toBe(409)
})

test('an address that cannot be read answers 404', async () => {
    const w = world('planned', 'nothing in the way')
    expect(await w.status('/projects/%E0%A4')).toBe(404)
    expect(await w.status('/changes/%E0%A4')).toBe(404)
})

test('a setup that is refused leaves no app behind', async () => {
    const w = world('planned', 'nothing in the way')
    const repo = makeRepo({ files: { 'README.md': 'x\n' } })
    cleanups.push(() => repo.cleanup())
    const response = await w.send('/setup/start', {
        path: repo.path,
        focus: 'maintain',
        url: 'ftp://nowhere',
    })
    expect(response.status).toBe(400)
    expect(listApps(w.db).map((app) => app.id)).toEqual(['fern', 'lunchbox'])
})

test('nothing to do is only said after a look, and busy only when it holds work back', async () => {
    const resting = world('refused', 'nothing in the way')
    resting.db.query('DELETE FROM runs').run()
    const card = async (): Promise<string | undefined> =>
        (await resting.get<Home>('/home')).apps.find((a) => a.id === 'lunchbox')
            ?.line
    expect(await card()).toBe('Not looked at yet, the first look is coming')
    setMeta(resting.db, SCANS_WAITING_KEY, NOW.toISOString())
    expect(await card()).toBe('Not looked at yet: this computer is busy')
    expect((await resting.get<Home>('/home')).status.stoppedBecause).toBe(
        'busy',
    )

    const working = world('working', 'nothing in the way')
    working.db.query('DELETE FROM runs').run()
    setMeta(working.db, SCANS_WAITING_KEY, NOW.toISOString())
    const { status } = await working.get<Home>('/home')
    expect(status.stoppedBecause).toBeNull()
    expect(status.sentence).not.toContain('busy')
})

const AGENT_MERGES = {
    detectors: [staleVersion(VERSION_RECIPE, 'agent'), noLicense],
    config: '[verify]\ncommand = "sh test.sh"\n',
    globalConfig: '[policy]\nagentAutoMerge = true\n',
}
const FIX = 'cp latest.txt VERSION'

test('signed out, nothing is sent and no try is lost, and it goes on once signed in', async () => {
    const w = await makeWorld(AGENT_MERGES)
    cleanups.push(() => w.cleanup())
    await w.scanAll()
    const id = w.findingId()
    const signedOut = join(w.stub.dir, 'signed-out')
    const asked = join(w.stub.dir, 'last-args')
    // Signed out in the middle of the work, then before the next one.
    w.stub.mode('invalid', `touch ${signedOut}`)
    expect((await attemptFix(w.env, id)).status).toBe('parked')
    expect(getFinding(w.db, id)?.state).toBe('open')
    rmSync(asked)
    expect((await attemptFix(w.env, id)).status).toBe('skipped')
    expect(existsSync(asked)).toBe(false)
    rmSync(signedOut)
    // Signing in is noticed within a few seconds.
    w.clock.at = new Date(w.clock.at.getTime() + 5_000)
    w.stub.mode('success', FIX)
    expect((await attemptFix(w.env, id)).status).toBe('merged')
    expect(
        listAttempts(w.db, id).filter((a) => a.outcome !== 'parked'),
    ).toHaveLength(1)
})

test('an app that used its part of the week says so, and when it goes on', async () => {
    const w = world('planned', 'nothing in the way')
    w.db
        .query(
            "UPDATE findings SET watcher = 'review', detector = 'review/bugs', kind = 'bug' WHERE id = ?",
        )
        .run(w.id)
    startAgentRun(w.db, {
        appId: 'lunchbox',
        purpose: 'review:bugs',
        engine: 'claude',
        model: 'sonnet',
        at: at(-1),
    })
    w.db.query('UPDATE agent_runs SET week_share = 90').run()
    const home = await w.get<Home>('/home')
    expect(home.apps.find((a) => a.id === 'lunchbox')?.line).toStartWith(
        'It used its part of the week, goes on ',
    )
    expect(home.status.sentence).toStartWith(
        'Lunchbox used its part of the week, goes on ',
    )
    const project = await w.get<Project>('/projects/lunchbox')
    expect(project.next?.sentence).toBe('It goes on with Lunchbox')
    expect(await w.takes(NOW)).toBe(false)
})

test('signed out, a look for bugs is not sent and is not counted, so it starts at sign-in', async () => {
    const w = await makeWorld(AGENT_MERGES)
    cleanups.push(() => w.cleanup())
    const signedOut = join(w.stub.dir, 'signed-out')
    const due = (): boolean =>
        jobSchedule(w.db, w.app.id, 'bugs', w.clock.at, 30 * 86_400_000).due
    writeFileSync(signedOut, '')
    expect((await runReview(w.env, w.app, 'bugs')).status).toBe('refused')
    expect(due()).toBe(true)
    rmSync(signedOut)
    w.clock.at = new Date(w.clock.at.getTime() + 5_000)
    w.stub.mode('invalid', `touch ${signedOut}`)
    expect((await runReview(w.env, w.app, 'bugs')).status).toBe('limited')
    expect(due()).toBe(true)
})

test('with full freedom, a change that stops at ready says why', async () => {
    const w = await makeWorld({
        ...AGENT_MERGES,
        globalConfig: '[policy]\nagentAutoMerge = false\n',
    })
    cleanups.push(() => w.cleanup())
    await w.scanAll()
    setFreedom(w.db, w.ctx, w.app, 'everything')
    w.stub.mode('success', FIX)
    const id = w.findingId()
    expect((await attemptFix(w.env, id)).status).toBe('proposed')
    expect(getChange(w.db, id).failure).toBe(
        'It did not go online by itself: your settings keep what the AI wrote waiting for you.',
    )
})

// A killed process nobody has reaped yet is dead too.
const alive = (pid: number): boolean => {
    try {
        return !readFileSync(`/proc/${pid}/stat`, 'utf8').includes(') Z ')
    } catch {
        return false
    }
}

test.skipIf(!Bun.which('setpriv'))(
    'the AI’s process dies with the program, even killed outright',
    async () => {
        const box = makeHome()
        cleanups.push(() => box.cleanup())
        const file = join(box.path, 'pid')
        const ctx = join(import.meta.dir, '../src/core/ctx.ts')
        const program = Bun.spawn([
            process.execPath,
            '-e',
            `const { realCtx } = await import('${ctx}')
             await realCtx({ quiet: true }).exec('sh', ['-c', 'echo $$ > ${file}; exec sleep 60'], { group: true })`,
        ])
        cleanups.push(() => program.kill('SIGKILL'))
        await until('the child starts', () =>
            existsSync(file) ? readFileSync(file, 'utf8').trim() !== '' : false,
        )
        const child = Number(readFileSync(file, 'utf8'))
        expect(alive(child)).toBe(true)
        program.kill('SIGKILL')
        await until('the child dies', () => !alive(child))
    },
    30_000,
)
