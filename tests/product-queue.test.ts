import { afterEach, expect, test } from 'bun:test'
import {
    answerQuestion,
    askQuestion,
    createRequest,
    getChange,
    openQuestion,
    patchChange,
} from '../src/core/changes.ts'
import { insertAttempt } from '../src/core/attempts.ts'
import { openDb } from '../src/core/db.ts'
import { recordEvent } from '../src/core/events.ts'
import {
    getFinding,
    resolveMissing,
    setIntent,
    transition,
} from '../src/core/finding.ts'
import { runEventsAfter } from '../src/core/live.ts'
import { setFocus, setFreedom } from '../src/core/registry.ts'
import type { Focus, Freedom, Policy } from '../src/core/types.ts'
import { agentRunsOf, startAgentRun } from '../src/agent/record.ts'
import { attemptFix, nextCandidates, processIntent } from '../src/fix/index.ts'
import { giveUpIntent } from '../src/fix/intents.ts'
import { recoverInterrupted } from '../src/fix/recover.ts'
import { decide } from '../src/fix/verdict.ts'
import { type World, makeWorld, noLicense, staleVersion } from './fixkit.ts'
import { type SeedFinding, seedDb } from './seed.ts'

let world: World | null = null
afterEach(() => {
    world?.cleanup()
    world = null
})

const at = new Date('2026-02-01T00:00:00.000Z')
const FOUND: Record<string, SeedFinding> = {
    update: { app: 'a', watcher: 'deps', fix: 'deterministic' },
    vulnerability: { app: 'a', watcher: 'security', fix: 'deterministic' },
    breakage: { app: 'a', watcher: 'ci', fix: 'agent' },
    bug: { app: 'a', watcher: 'review', kind: 'bug', fix: 'agent' },
    idea: { app: 'a', watcher: 'review', kind: 'idea', fix: 'feature' },
    accepted: { app: 'a', watcher: 'review', kind: 'idea', fix: 'feature' },
    readme: { app: 'a', watcher: 'hygiene', fix: 'deterministic' },
    actions: {
        app: 'a',
        watcher: 'security',
        kind: 'unpinned-actions',
        fix: 'deterministic',
    },
}

test.each([
    [
        'maintain',
        [
            'request',
            'accepted',
            'answered',
            'vulnerability',
            'breakage',
            'update',
        ],
    ],
    ['fix', ['request', 'accepted', 'answered', 'breakage', 'bug']],
    ['build', ['request', 'accepted', 'answered', 'breakage', 'vulnerability']],
] as [Focus, string[]][])(
    'the job %s takes what was asked, what an answer unblocked, then its own work',
    (focus, expected) => {
        const db = openDb(':memory:')
        const names = Object.keys(FOUND)
        const ids = seedDb(db, {
            apps: [{ id: 'a' }],
            findings: [
                ...names.map((name) => ({
                    ...FOUND[name]!,
                    subject: name,
                    detector: `seed/${name}`,
                })),
                {
                    ...FOUND.update!,
                    subject: 'answered',
                    detector: 'seed/answered',
                    state: 'needs_you',
                },
            ],
        })
        db.query("UPDATE apps SET focus = ? WHERE id = 'a'").run(focus)
        const nameOf = new Map(ids.map((id, i) => [id, names[i] ?? 'answered']))
        nameOf.set(createRequest(db, 'a', 'Add search', at), 'request')
        const later = new Date(at.getTime() + 1000).toISOString()
        patchChange(db, ids[names.indexOf('accepted')]!, { acceptedAt: later })
        const answered = ids.at(-1)!
        answerQuestion(
            db,
            answered,
            askQuestion(db, answered, 'Which?', [], at),
            'This one',
            at,
        )
        expect(nextCandidates(db).map((id) => nameOf.get(id))).toEqual(
            expected as string[],
        )
        expect(nextCandidates(db, { app: 'other' })).toEqual([])
        db.close()
    },
)

const VERDICTS: [Freedom, boolean, boolean][] = [
    ['ask', false, false],
    ['small', true, false],
    ['everything', true, true],
]
test.each(VERDICTS)(
    'freedom %s: proven repairs alone %p, proven new things alone %p',
    (freedom, repairs, news) => {
        const alone = (fix: 'agent' | 'feature', proofStrength = 'strong') =>
            decide({
                finding: {
                    watcher: 'deps',
                    detector: 'deps/outdated',
                    kind: 'outdated',
                    evidence: null,
                    fix,
                },
                policy: {
                    mode: freedom === 'ask' ? 'propose' : 'auto',
                    freedom,
                    autoMerge: ['*'],
                    agentAutoMerge: true,
                } satisfies Pick<
                    Policy,
                    'mode' | 'freedom' | 'autoMerge' | 'agentAutoMerge'
                >,
                modeChosen: true,
                proofStrength,
                agentTouched: true,
            }).action === 'merge-alone'
        expect(alone('agent')).toBe(repairs)
        expect(alone('feature')).toBe(news)
        expect(alone('agent', 'weak')).toBe(false)
        expect(alone('feature', 'weak')).toBe(false)
        expect(alone('agent', 'started')).toBe(freedom === 'everything')
        expect(alone('feature', 'started')).toBe(freedom === 'everything')
    },
)

async function chosen(focus: Focus, freedom: Freedom): Promise<World> {
    world = await makeWorld({
        mode: null,
        files: {
            'test.sh':
                '#!/bin/sh\necho " $(ls tests/*.test.js | wc -l) pass"\n',
        },
        detectors: [staleVersion(undefined, 'agent'), noLicense],
    })
    const app = setFocus(world.db, world.ctx, world.app, focus)
    setFreedom(world.db, world.ctx, app, freedom)
    return world
}

const FEATURE =
    'echo "export const wanted = true" > wanted.ts; echo "test(1)" > tests/wanted.test.js'

test.each([
    ['small', 'proposed'],
    ['everything', 'merged'],
] as [Freedom, string][])(
    'a proven request with freedom %s ends %s',
    async (freedom, expected) => {
        const w = await chosen('build', freedom)
        w.stub.mode('success', FEATURE)
        const id = createRequest(w.db, w.app.id, 'Add search', w.clock.at)
        const result = await attemptFix(w.env, id)
        expect([result.status, result.reason]).toEqual([
            expected,
            expected === 'merged' ? null : expect.any(String),
        ])
        const steps = runEventsAfter(w.db, 0, id).flatMap((e) => e.step ?? [])
        expect(steps).toEqual([
            'understanding',
            'changing',
            'checking',
            expected === 'merged' ? 'online' : 'waiting',
        ])
        expect(agentRunsOf(w.db, id)).toMatchObject([
            { status: 'done', engine: 'claude', purpose: 'build' },
        ])
    },
)

test('a question parks its change only and its answer reaches the next try', async () => {
    const w = await chosen('build', 'ask')
    const id = createRequest(w.db, w.app.id, 'Add search', w.clock.at)
    const other = createRequest(w.db, w.app.id, 'Add a menu', w.clock.at)
    w.stub.mode('needs_human_denied')
    expect((await attemptFix(w.env, id)).status).toBe('needs_you')
    const question = openQuestion(w.db, id)
    expect(question?.text.length).toBeGreaterThan(0)
    expect(getFinding(w.db, id)).toMatchObject({
        state: 'needs_you',
        attempts: 0,
    })
    expect((await attemptFix(w.env, id, { force: true })).status).toBe(
        'skipped',
    )
    expect(nextCandidates(w.db)).toEqual([other])
    answerQuestion(w.db, id, question!.id, 'Only by title', w.clock.at)
    w.stub.mode('success', FEATURE)
    expect((await attemptFix(w.env, id)).status).toBe('proposed')
    const { readFileSync } = await import('node:fs')
    expect(readFileSync(`${w.stub.dir}/last-args`, 'utf8')).toContain(
        'Only by title',
    )
})

test('work cut by a stop goes back in line without counting as a try', async () => {
    const w = await chosen('build', 'ask')
    const id = createRequest(w.db, w.app.id, 'Add search', w.clock.at)
    const stop = new AbortController()
    w.hooks.afterExec = (cmd) => {
        if (cmd === w.stub.bin) stop.abort()
    }
    w.stub.mode('success', FEATURE)
    const result = await attemptFix({ ...w.env, signal: stop.signal }, id)
    expect(result.status).toBe('parked')
    expect(getFinding(w.db, id)).toMatchObject({ state: 'open', attempts: 0 })
    expect(getChange(w.db, id).step).toBeNull()
})

test('what a crash left half done is put back in line at the next start', async () => {
    const w = await chosen('build', 'ask')
    const id = createRequest(w.db, w.app.id, 'Add search', w.clock.at)
    w.db.query("UPDATE findings SET state = 'fixing' WHERE id = ?").run(id)
    startAgentRun(w.db, {
        appId: w.app.id,
        changeId: id,
        purpose: 'build',
        engine: 'claude',
        model: 'sonnet',
        at: w.clock.at.toISOString(),
    })
    expect(recoverInterrupted(w.env)).toBe(1)
    expect(getFinding(w.db, id)?.state).toBe('open')
    expect(agentRunsOf(w.db, id)[0]?.status).toBe('stopped')
    expect(nextCandidates(w.db)).toEqual([id])
})

test('an approval that fails is given up once and said plainly', async () => {
    const w = await chosen('build', 'ask')
    const [id = ''] = seedDb(w.db, {
        findings: [{ app: w.app.id, state: 'proposed', branch: 'gone' }],
    })
    setIntent(w.db, id, 'approve', { actor: 'user', now: w.clock.at })
    giveUpIntent(w.env, {
        findingId: id,
        intent: 'approve',
        status: 'refused',
        reason: 'the branch is gone',
    } as never)
    expect(getFinding(w.db, id)?.intent).toBeNull()
    expect(getChange(w.db, id)).toMatchObject({
        failure: 'It could not go online. Nothing was changed.',
        failureNext: 'Put it online again, or say no to it.',
    })
})

test('a scan does not resolve a change that is on its way online', () => {
    const db = openDb(':memory:')
    const [id = ''] = seedDb(db, {
        apps: [{ id: 'a' }],
        findings: [{ app: 'a', state: 'proposed', intent: 'approve' }],
    })
    expect(resolveMissing(db, 'a', 'seed/finding', new Set(), at)).toBe(0)
    expect(getFinding(db, id)?.state).toBe('proposed')
    db.close()
})

test('a question closes with the state that asked it', () => {
    const db = openDb(':memory:')
    const [id = ''] = seedDb(db, {
        apps: [{ id: 'a' }],
        findings: [{ app: 'a', state: 'needs_you' }],
    })
    askQuestion(db, id, 'Which?', [], at)
    transition(db, id, 'open', { actor: 'user', now: at })
    expect(openQuestion(db, id)).toBeNull()
    db.close()
})

test('a stop during a recipe command is not a failed try', async () => {
    world = await makeWorld({
        detectors: [
            staleVersion({
                commands: [['sh', '-c', 'exit 1']],
                allowedPaths: ['VERSION'],
            }),
            noLicense,
        ],
    })
    await world.scanAll()
    const id = world.findingId()
    const stop = new AbortController()
    world.hooks.afterExec = (_, args) => {
        if (args.includes('exit 1')) stop.abort()
    }
    const result = await attemptFix({ ...world.env, signal: stop.signal }, id)
    expect(result.status).toBe('parked')
    expect(getFinding(world.db, id)).toMatchObject({
        state: 'open',
        attempts: 0,
    })
})

test('a stop does not lose the retry the owner asked for', async () => {
    const w = await chosen('build', 'ask')
    const id = createRequest(w.db, w.app.id, 'Add search', w.clock.at)
    setIntent(w.db, id, 'fix', { actor: 'user', now: w.clock.at })
    const stop = new AbortController()
    w.hooks.afterExec = (cmd) => {
        if (cmd === w.stub.bin) stop.abort()
    }
    w.stub.mode('success', FEATURE)
    await processIntent({ ...w.env, signal: stop.signal }, id)
    expect(getFinding(w.db, id)).toMatchObject({
        state: 'open',
        intent: 'fix',
    })
})

test('a crash during the retry the owner asked for keeps it asked', async () => {
    const w = await chosen('build', 'ask')
    const id = createRequest(w.db, w.app.id, 'Add search', w.clock.at)
    w.db.query("UPDATE findings SET state = 'fixing' WHERE id = ?").run(id)
    const n = insertAttempt(w.db, {
        findingId: id,
        how: 'agent',
        startedAt: w.clock.at.toISOString(),
    })
    recordEvent(w.db, {
        ts: w.clock.at.toISOString(),
        appId: w.app.id,
        findingId: id,
        actor: 'runner',
        action: 'fix_started',
        detail: { attempt: n, intent: 'fix' },
    })
    recoverInterrupted(w.env)
    expect(getFinding(w.db, id)?.intent).toBe('fix')
})
