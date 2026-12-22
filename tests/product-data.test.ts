import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import type { Mode } from '../src/core/types.ts'
import {
    answerQuestion,
    askQuestion,
    changeState,
    createRequest,
    getChange,
    openQuestion,
    setStep,
} from '../src/core/changes.ts'
import { migrate } from '../src/core/db.ts'
import { getFinding, transition } from '../src/core/finding.ts'
import { recordRunEvent, runEventsAfter } from '../src/core/live.ts'
import {
    findApp,
    requireApp,
    setFocus,
    setFreedom,
    setRules,
} from '../src/core/registry.ts'
import { fakeCtx } from './kit.ts'
import { seedDb } from './seed.ts'

const BEFORE = 9

function open(version?: number): Database {
    const db = new Database(':memory:', { strict: true })
    db.exec('PRAGMA foreign_keys = ON')
    migrate(db, version)
    return db
}

test('an old database gets a job and a freedom from its stored mode', () => {
    const db = open(BEFORE)
    seedDb(db, {
        apps: [
            { id: 'report', mode: 'report' as Mode },
            { id: 'propose', mode: 'propose' },
            { id: 'auto', mode: 'auto', paused: true },
            { id: 'none' },
        ],
        findings: [
            {
                app: 'auto',
                subject: 'kept',
                attempts: [{ n: 1, how: 'agent' }],
            },
        ],
    })
    db.exec(
        `INSERT INTO events (ts, app_id, actor, action) VALUES ('2026-03-01T00:00:00.000Z', 'auto', 'user', 'app_paused')`,
    )
    db.exec(
        `INSERT INTO reviews (app_id, kind, started_at) VALUES ('auto', 'ideas', 't')`,
    )
    migrate(db)
    const rows = db
        .query(
            'SELECT id, focus, freedom, started_at IS NOT NULL AS started, paused_at AS pausedAt FROM apps ORDER BY id',
        )
        .all()
    expect(rows).toEqual([
        {
            id: 'auto',
            focus: 'maintain',
            freedom: 'small',
            started: 1,
            pausedAt: '2026-03-01T00:00:00.000Z',
        },
        {
            id: 'none',
            focus: null,
            freedom: null,
            started: 0,
            pausedAt: null,
        },
        {
            id: 'propose',
            focus: 'maintain',
            freedom: 'ask',
            started: 1,
            pausedAt: null,
        },
        {
            id: 'report',
            focus: 'maintain',
            freedom: 'ask',
            started: 1,
            pausedAt: null,
        },
    ])
    expect(requireApp(db, 'report').policy.mode).toBe('propose')
    expect(db.query('SELECT COUNT(*) AS n FROM attempts').get()).toEqual({
        n: 1,
    })
    expect(db.query('SELECT kind FROM reviews').get()).toEqual({
        kind: 'ideas',
    })
    expect(db.query('PRAGMA foreign_key_check').all()).toEqual([])
    expect(db.query('PRAGMA foreign_keys').get()).toEqual({ foreign_keys: 1 })
})

test('an undone and a refused change stay told apart after the migration', () => {
    const db = open(BEFORE)
    const [undone, refused] = seedDb(db, {
        apps: [{ id: 'a' }],
        findings: [
            {
                app: 'a',
                subject: 'undone',
                events: [
                    { ts: '2026-02-01T00:00:00.000Z', action: 'reverted' },
                ],
            },
            {
                app: 'a',
                subject: 'refused',
                events: [
                    { ts: '2026-02-01T00:00:00.000Z', action: 'rejected' },
                ],
            },
        ],
    }) as [string, string]
    db.exec('UPDATE findings SET hold = 1')
    migrate(db)
    const stateOf = (id: string) => changeState(db, getFinding(db, id)!)
    expect(stateOf(undone)).toBe('undone')
    expect(stateOf(refused)).toBe('refused')
})

test('run events can be read from a number and never changed', () => {
    const db = open()
    const ts = '2026-02-01T00:00:00.000Z'
    const first = recordRunEvent(db, { ts, kind: 'say', sentence: 'one' })
    recordRunEvent(db, { ts, kind: 'say', sentence: 'two' })
    expect(runEventsAfter(db, first).map((e) => e.sentence)).toEqual(['two'])
    expect(() => db.exec("UPDATE run_events SET sentence = 'x'")).toThrow(
        /append-only/,
    )
    expect(() => db.exec('DELETE FROM run_events')).toThrow(/append-only/)
})

test('job, freedom and rules are stored on the app, and freedom needs a job', () => {
    const db = open()
    const ctx = fakeCtx()
    seedDb(db, { apps: [{ id: 'a' }] })
    expect(() =>
        setFreedom(db, ctx, requireApp(db, 'a'), 'everything'),
    ).toThrow(/Choose a job/)
    setFocus(db, ctx, requireApp(db, 'a'), 'build')
    expect(findApp(db, 'a')).toMatchObject({ focus: 'build', freedom: 'ask' })
    expect(requireApp(db, 'a').policy.mode).toBe('propose')
    setFreedom(db, ctx, requireApp(db, 'a'), 'everything')
    expect(requireApp(db, 'a').policy.mode).toBe('auto')
    setRules(db, ctx, requireApp(db, 'a'), ['  Keep it   blue ', '', 'No ads'])
    expect(requireApp(db, 'a').rules).toEqual(['Keep it blue', 'No ads'])
    expect(() =>
        setRules(db, ctx, requireApp(db, 'a'), ['x'.repeat(301)]),
    ).toThrow(/characters/)
})

test('a request, its steps and its question live under one id', () => {
    const db = open()
    const now = new Date('2026-02-01T00:00:00.000Z')
    seedDb(db, { apps: [{ id: 'a' }] })
    const id = createRequest(db, 'a', ' Add a dark theme ', now)
    const read = () => getFinding(db, id)!
    expect(getChange(db, id).asked).toBe('Add a dark theme')
    expect(changeState(db, read())).toBe('planned')
    transition(db, id, 'queued', { actor: 'runner', now })
    transition(db, id, 'fixing', { actor: 'runner', now })
    setStep(db, read(), 'changing', now)
    setStep(db, read(), 'changing', now)
    transition(db, id, 'needs_you', { actor: 'runner', now })
    const question = askQuestion(db, id, 'Which one?', ['Blue', 'Grey'], now)
    expect(changeState(db, read())).toBe('question')
    expect(() => answerQuestion(db, id, question, '  ', now)).toThrow()
    answerQuestion(db, id, question, 'Blue', now)
    expect(() => answerQuestion(db, id, question, 'Grey', now)).toThrow(
        /already/,
    )
    expect(openQuestion(db, id)).toBeNull()
    expect(read().state).toBe('open')
    expect(getChange(db, id).unblockedAt).toBe(now.toISOString())
    expect(runEventsAfter(db, 0, id).map((e) => e.step ?? e.state)).toEqual([
        'planned',
        'changing',
        'waiting',
        'question',
        'planned',
    ])
    expect(() => createRequest(db, 'a', '   ', now)).toThrow()
})
