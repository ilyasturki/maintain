import { expect, test } from 'bun:test'
import { openDb } from '../src/core/db.ts'
import {
    TransitionError,
    canTransition,
    fingerprint,
    getFinding,
    resolveFindingId,
    setIntent,
    transition,
    upsertDetected,
    resolveMissing,
} from '../src/core/finding.ts'
import { STATES, type FindingState } from '../src/core/types.ts'
import { seedDb } from './seed.ts'

const NOW = new Date('2026-02-01T00:00:00.000Z')

const ALLOWED: [FindingState, FindingState][] = [
    ['open', 'queued'],
    ['needs_you', 'queued'],
    ['needs_you', 'open'],
    ['queued', 'fixing'],
    ['fixing', 'proposed'],
    ['fixing', 'merged'],
    ['fixing', 'needs_you'],
    ['fixing', 'gave_up'],
    ['fixing', 'open'],
    ['gave_up', 'open'],
    ['proposed', 'needs_you'],
    ['reverted', 'needs_you'],
    ['proposed', 'merged'],
    ['proposed', 'open'],
    ['merged', 'reverted'],
    ['merged', 'needs_you'],
    ['merged', 'open'],
    ['needs_you', 'reverted'],
    ['reverted', 'open'],
    ['dismissed', 'open'],
    ['resolved', 'open'],
    ['open', 'needs_you'],
    ...(
        [
            'open',
            'queued',
            'fixing',
            'proposed',
            'needs_you',
            'gave_up',
            'reverted',
        ] as const
    ).flatMap((state): [FindingState, FindingState][] => [
        [state, 'dismissed'],
    ]),
    ...(
        [
            'open',
            'queued',
            'fixing',
            'proposed',
            'merged',
            'needs_you',
            'gave_up',
            'reverted',
        ] as const
    ).flatMap((state): [FindingState, FindingState][] => [[state, 'resolved']]),
]

test('the fingerprint is a stable sha256 of app, detector, kind and subject', () => {
    const id = fingerprint('app', 'hygiene/no-readme', 'no-readme', 'README')
    expect(id).toMatch(/^[0-9a-f]{64}$/)
    expect(id).toBe(
        fingerprint('app', 'hygiene/no-readme', 'no-readme', 'README'),
    )
    expect(id).not.toBe(
        fingerprint('other', 'hygiene/no-readme', 'no-readme', 'README'),
    )
})

test('canTransition allows exactly the documented transitions', () => {
    const allowed = new Set(ALLOWED.map(([from, to]) => `${from}>${to}`))
    for (const from of STATES)
        for (const to of STATES)
            expect(canTransition(from, to), `${from} > ${to}`).toBe(
                allowed.has(`${from}>${to}`),
            )
})

test('transition writes its event and refuses a forbidden move without changing anything', () => {
    const db = openDb(':memory:')
    const [id] = seedDb(db, {
        apps: [{ id: 'a' }],
        findings: [{ app: 'a' }],
    }) as [string]
    const queued = transition(db, id, 'queued', { actor: 'runner', now: NOW })
    expect(queued.state).toBe('queued')
    expect(() =>
        transition(db, id, 'merged', { actor: 'runner', now: NOW }),
    ).toThrow(TransitionError)
    expect(getFinding(db, id)?.state).toBe('queued')
    const events = db
        .query<{ actor: string; action: string }, [string]>(
            'SELECT actor, action FROM events WHERE finding_id = ? ORDER BY id',
        )
        .all(id)
    expect(events.map((e) => e.action)).toEqual(['detected', 'queued'])
})

test('a resolved finding that comes back is reopened as reappeared with first_seen kept', () => {
    const db = openDb(':memory:')
    seedDb(db, { apps: [{ id: 'a' }] })
    const raw = {
        kind: 'k',
        subject: 's',
        severity: 'low' as const,
        title: 't',
        detail: '',
        evidence: null,
        fix: 'none' as const,
    }
    const first = upsertDetected(db, 'a', 'hygiene', 'x/y', raw, NOW)
    expect(first.outcome).toBe('created')
    resolveMissing(
        db,
        'a',
        'x/y',
        new Set(),
        new Date('2026-02-02T00:00:00.000Z'),
    )
    expect(getFinding(db, first.id)?.state).toBe('resolved')
    const again = upsertDetected(
        db,
        'a',
        'hygiene',
        'x/y',
        raw,
        new Date('2026-02-03T00:00:00.000Z'),
    )
    expect(again.outcome).toBe('reappeared')
    const finding = getFinding(db, first.id)
    expect(finding?.state).toBe('open')
    expect(finding?.firstSeen).toBe(NOW.toISOString())
    expect(finding?.resolvedAt).toBeNull()
    const actions = db
        .query<{ action: string }, [string]>(
            'SELECT action FROM events WHERE finding_id = ? ORDER BY id',
        )
        .all(first.id)
        .map((e) => e.action)
    expect(actions).toEqual(['detected', 'resolved', 'reappeared'])
})

test('a dismissed finding stays dismissed while reported and when it stops being reported', () => {
    const db = openDb(':memory:')
    seedDb(db, { apps: [{ id: 'a' }] })
    const raw = {
        kind: 'k',
        subject: 's',
        severity: 'low' as const,
        title: 't',
        detail: '',
        evidence: null,
        fix: 'none' as const,
    }
    const { id } = upsertDetected(db, 'a', 'hygiene', 'x/y', raw, NOW)
    transition(db, id, 'dismissed', { actor: 'user', now: NOW })
    upsertDetected(db, 'a', 'hygiene', 'x/y', raw, NOW)
    expect(getFinding(db, id)?.state).toBe('dismissed')
    resolveMissing(db, 'a', 'x/y', new Set(), NOW)
    expect(getFinding(db, id)?.state).toBe('dismissed')
})

test('a dismissal with an end date comes back once the date has passed and the detector still reports it', () => {
    const db = openDb(':memory:')
    seedDb(db, { apps: [{ id: 'a' }] })
    const raw = {
        kind: 'k',
        subject: 's',
        severity: 'low' as const,
        title: 't',
        detail: '',
        evidence: null,
        fix: 'none' as const,
    }
    const { id } = upsertDetected(db, 'a', 'hygiene', 'x/y', raw, NOW)
    const until = new Date('2026-03-01T00:00:00.000Z')
    transition(db, id, 'dismissed', {
        actor: 'user',
        now: NOW,
        until: until.toISOString(),
    })
    upsertDetected(db, 'a', 'hygiene', 'x/y', raw, new Date('2026-02-15'))
    expect(getFinding(db, id)?.state).toBe('dismissed')
    const back = upsertDetected(db, 'a', 'hygiene', 'x/y', raw, until)
    expect(back.outcome).toBe('reappeared')
    expect(getFinding(db, id)?.state).toBe('open')
    expect(getFinding(db, id)?.dismissUntil).toBeNull()
})

test('an intent is accepted only from the states where it makes sense, and writes an event', () => {
    const db = openDb(':memory:')
    const ids = seedDb(db, {
        apps: [{ id: 'a' }],
        findings: [
            { app: 'a', state: 'proposed' },
            { app: 'a', state: 'merged' },
            { app: 'a', state: 'needs_you' },
            { app: 'a', state: 'open' },
        ],
    })
    const [proposed, merged, needsYou, open] = ids as [
        string,
        string,
        string,
        string,
    ]
    const user = { actor: 'user' as const, now: NOW }
    expect(setIntent(db, proposed, 'approve', user).intent).toBe('approve')
    expect(setIntent(db, proposed, 'reject', user).intent).toBe('reject')
    expect(setIntent(db, merged, 'undo', user).intent).toBe('undo')
    expect(setIntent(db, needsYou, 'fix', user).intent).toBe('fix')
    expect(setIntent(db, open, 'fix', user).intent).toBe('fix')
    expect(() => setIntent(db, open, 'approve', user)).toThrow(TransitionError)
    expect(() => setIntent(db, proposed, 'undo', user)).toThrow(TransitionError)
    expect(() => setIntent(db, merged, 'fix', user)).toThrow(TransitionError)
    const actions = db
        .query<{ action: string }, [string]>(
            'SELECT action FROM events WHERE finding_id = ? ORDER BY id',
        )
        .all(proposed)
        .map((e) => e.action)
    expect(actions).toEqual(['detected', 'approve', 'reject'])
})

test('a transition clears the intent it consumes and records it', () => {
    const db = openDb(':memory:')
    const [id] = seedDb(db, {
        apps: [{ id: 'a' }],
        findings: [{ app: 'a', state: 'needs_you', intent: 'fix' }],
    }) as [string]
    const queued = transition(db, id, 'queued', { actor: 'runner', now: NOW })
    expect(queued.intent).toBeNull()
    const event = db
        .query<{ detail: string }, [string]>(
            "SELECT detail FROM events WHERE finding_id = ? AND action = 'queued'",
        )
        .get(id)
    expect(JSON.parse(event?.detail ?? '{}')).toMatchObject({
        clearedIntent: 'fix',
    })
})

test('a finding id prefix with SQL wildcards matches nothing', () => {
    const db = openDb(':memory:')
    seedDb(db, { apps: [{ id: 'a' }], findings: [{ app: 'a' }] })
    expect(() => resolveFindingId(db, '%%%%')).toThrow(/no finding matches/)
    expect(() => resolveFindingId(db, 'a_b_')).toThrow(/no finding matches/)
})

test('a refused move says it in plain words', () => {
    const db = openDb(':memory:')
    const [id] = seedDb(db, {
        apps: [{ id: 'a' }],
        findings: [{ app: 'a' }],
    }) as [string]
    const actor = { actor: 'user', now: NOW } as const
    expect(() => transition(db, id, 'open', actor)).toThrow(
        'this finding is already open',
    )
    transition(db, id, 'queued', actor)
    expect(() => transition(db, id, 'merged', actor)).toThrow(
        'this finding is queued, so it cannot become merged',
    )
})

test('reopening a finding that waits on you brings it back open with its hold and writes an event', () => {
    const db = openDb(':memory:')
    const [id] = seedDb(db, {
        apps: [{ id: 'a' }],
        findings: [{ app: 'a', state: 'needs_you' }],
    }) as [string]
    db.query('UPDATE findings SET hold = 1 WHERE id = ?').run(id)
    const reopened = transition(db, id, 'open', { actor: 'user', now: NOW })
    expect(reopened.state).toBe('open')
    expect(reopened.hold).toBe(true)
    const last = db
        .query<{ actor: string; action: string }, [string]>(
            'SELECT actor, action FROM events WHERE finding_id = ? ORDER BY id DESC LIMIT 1',
        )
        .get(id)
    expect(last).toEqual({ actor: 'user', action: 'open' })
})
