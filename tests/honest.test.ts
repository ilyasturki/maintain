import { afterEach, expect, test } from 'bun:test'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Change, Home, Project } from '../src/api/product.ts'
import { isPlain } from '../src/api/sentences.ts'
import { startServer } from '../src/api/server.ts'
import { parkAi, recordAllowance } from '../src/core/allowance.ts'
import { askQuestion } from '../src/core/changes.ts'
import { realCtx } from '../src/core/ctx.ts'
import { openDb } from '../src/core/db.ts'
import type { FindingState, Intent } from '../src/core/types.ts'
import { DETECTORS } from '../src/detectors/index.ts'
import { acquireLock } from '../src/fix/lock.ts'
import { processQueue } from '../src/fix/queue.ts'
import { holdDaemon, makeHome } from './kit.ts'
import { type SeedAttempt, type SeedFinding, seedDb } from './seed.ts'
import { stubEngine } from './stub-engine.ts'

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
            Array.from({ length: 20 }, (_, i) => ({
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
    const [id] = seedDb(db, {
        apps: [
            { id: 'lunchbox', name: 'Lunchbox', mode: 'propose' },
            { id: 'fern', name: 'Fern' },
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
    return { id, get, takes, lift }
}

const paused = (c: Condition) => c === 'all paused' || c === 'app paused'
const orders = ['going online', 'undoing']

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
        if (paused(condition) && !orders.includes(state)) {
            expect(card?.line).toBe('Paused by you')
        }
        if (orders.includes(state) && condition !== 'no job')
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

        const coming = project.coming.some((c) => c.id === w.id)
        const now = await w.takes(NOW)
        if (condition === 'no job' && !orders.includes(state)) {
            expect(now).toBe(false)
            expect(coming).toBe(false)
        }
        if (orders.includes(state)) expect(now).toBe(true)
        if (card?.line === 'Nothing to do right now') expect(now).toBe(false)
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
