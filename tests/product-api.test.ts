import { afterEach, expect, test } from 'bun:test'
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { EngineStatus } from '../src/agent/engine.ts'
import type { Change, Home, Plan, Project, Setup } from '../src/api/product.ts'
import { startAgentRun } from '../src/agent/record.ts'
import { checksOf, isPlain, proofOf } from '../src/api/sentences.ts'
import { startServer } from '../src/api/server.ts'
import { recordAllowance } from '../src/core/allowance.ts'
import {
    type Proof,
    insertAttempt,
    updateAttempt,
} from '../src/core/attempts.ts'
import {
    askQuestion,
    createRequest,
    getChange,
    patchChange,
    setStep,
} from '../src/core/changes.ts'
import { realCtx } from '../src/core/ctx.ts'
import { type Db, openDb } from '../src/core/db.ts'
import type { Detector } from '../src/core/detector.ts'
import { type RawFinding, getFinding } from '../src/core/finding.ts'
import { noteOwnChecks } from '../src/core/checks.ts'
import { keepShown } from '../src/core/yes.ts'
import { getMeta } from '../src/core/meta.ts'
import { ENDINGS } from '../src/fix/endings.ts'
import { acquireLock } from '../src/fix/lock.ts'
import { REDO } from '../src/fix/stuck.ts'
import { NOT_AS_SHOWN } from '../src/fix/verdict.ts'
import { daemonLockPath } from '../src/daemon/lock.ts'
import { listApps, requireApp } from '../src/core/registry.ts'
import type { Focus, Freedom } from '../src/core/types.ts'
import { holdDaemon, makeHome, makeRepo } from './kit.ts'
import { type SeedFinding, type SeedSpec, seedDb } from './seed.ts'
import { stubEngine } from './stub-engine.ts'

const cleanups: (() => unknown)[] = []
afterEach(async () => {
    for (const clean of cleanups.splice(0).toReversed()) await clean()
})

const NOW = new Date('2026-03-10T12:00:00.000Z')

type Options = {
    focus?: Focus | null
    freedom?: Freedom
    ai?: Partial<EngineStatus>
    running?: boolean
    detectors?: Detector[]
}

function setup(findings: SeedFinding[] = [], options: Options = {}) {
    const home = makeHome()
    cleanups.push(() => home.cleanup())
    const state = home.env.MAINTAIN_HOME as string
    const configDir = home.env.XDG_CONFIG_HOME as string
    mkdirSync(configDir, { recursive: true })
    writeFileSync(
        join(configDir, 'config.toml'),
        '[fix]\nallowUnsandboxed = true\n',
    )
    if (options.running !== false) holdDaemon(state)
    const db = openDb(':memory:')
    const spec: SeedSpec = {
        apps: [
            { id: 'lunchbox', name: 'Lunchbox' },
            { id: 'fern', name: 'Fern' },
        ],
        findings,
    }
    const ids = seedDb(db, spec)
    const focus = options.focus === undefined ? 'maintain' : options.focus
    db.query(
        "UPDATE apps SET focus = ?, freedom = ? WHERE id = 'lunchbox'",
    ).run(focus, options.freedom ?? 'ask')
    const nudged: (string | undefined)[] = []
    const server = startServer({
        env: {
            db,
            ctx: { ...realCtx({ quiet: true }), now: () => NOW },
            configDir,
            home: state,
            version: '1',
            engine: stubEngine(options.ai),
            detectors: options.detectors ?? [],
            runner: { nudge: (id) => nudged.push(id), working: () => [] },
        },
        port: 0,
        host: '127.0.0.1',
        uiDir: null,
        token: null,
    })
    cleanups.push(() => server.stop(true))
    const base = `http://127.0.0.1:${server.port}`
    const get = async <T>(path: string): Promise<T> => {
        const response = await fetch(`${base}/api${path}`)
        const body = await response.json()
        if (!response.ok) throw new Error(JSON.stringify(body))
        return body as T
    }
    const send = (path: string, body?: unknown): Promise<Response> =>
        fetch(`${base}/api${path}`, {
            method: 'POST',
            headers: { 'x-maintain': '1', origin: base },
            body: body === undefined ? undefined : JSON.stringify(body),
        })
    const post = async <T>(path: string, body?: unknown): Promise<T> => {
        const response = await send(path, body)
        const answer = await response.json()
        if (!response.ok) throw new Error(JSON.stringify(answer))
        return answer as T
    }
    return { db, ids, base, get, send, post, home, state, nudged }
}

const update: SeedFinding = {
    app: 'lunchbox',
    watcher: 'deps',
    title: '3 updates in bun.lock',
    detail: 'The lockfile at /srv/lunchbox is behind.',
    fix: 'deterministic',
    recipe: { commands: [], allowedPaths: [] },
}
const idea: SeedFinding = {
    app: 'lunchbox',
    watcher: 'review',
    kind: 'idea',
    title: 'Let people share a menu',
    detail: 'A link would do.',
    fix: 'feature',
}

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

function question(db: Db, id: string): number {
    db.query("UPDATE findings SET state = 'needs_you' WHERE id = ?").run(id)
    return askQuestion(db, id, 'Which colour?', ['Red', 'Blue'], NOW)
}

test('home: what is happening, who needs you, each app and what was done', async () => {
    const s = setup(
        [
            { ...update, subject: 'ready', state: 'proposed', branch: 'b' },
            { ...update, subject: 'asks' },
            {
                ...update,
                subject: 'done',
                state: 'merged',
                mergedSha: 'abc',
                mergedAt: '2026-03-10T08:00:00.000Z',
                events: [{ ts: '2026-03-10T08:00:00.000Z', action: 'merged' }],
            },
            { ...idea },
        ],
        { focus: 'build' },
    )
    question(s.db, s.ids[1] as string)
    const home = await s.get<Home>('/home')
    expect(home.now).toBe(NOW.toISOString())
    expect(home.ai).toMatchObject({
        engine: 'claude',
        connected: true,
        plan: 'Max',
        billing: 'plan',
        stopAtPercent: 60,
        problem: null,
    })
    expect(home.needsYou.map((n) => n.type)).toEqual(['ready', 'question'])
    const lunchbox = await s.get<Project>('/projects/lunchbox')
    expect(lunchbox.ideas).toMatchObject([{ type: 'idea' }])
    expect(lunchbox.needsYou).toHaveLength(2)
    expect(home.needsYou[1]?.question).toMatchObject({
        text: 'Which colour?',
        options: ['Red', 'Blue'],
        answer: null,
    })
    expect(home.apps).toMatchObject([
        { id: 'fern', state: 'new', focus: null },
        { id: 'lunchbox', state: 'calling', focus: 'build', freedom: 'ask' },
    ])
    expect(home.done).toMatchObject([
        { id: s.ids[2], state: 'online', kind: 'update', canUndo: true },
    ])
    expect(sentences(home).filter((text) => !isPlain(text))).toEqual([])
})

const reactIn = (manifest: string, current: string, target: string) => ({
    packages: [{ name: 'react', manifest, current, target }],
})

test('a name that moves in two folders, or as a range, is read from the right file', async () => {
    const made = (path: string, from: string, to: string) => ({
        path,
        name: 'react',
        from,
        to,
    })
    const ready = (subject: string, packages: unknown[]): SeedFinding => ({
        ...update,
        detector: 'deps/outdated',
        kind: 'outdated',
        title: 'Update the building blocks',
        state: 'proposed',
        branch: 'b',
        subject,
        evidence: { packages } as SeedFinding['evidence'],
    })
    const at = (manifest: string, current: string, target: string) => ({
        name: 'react',
        manifest,
        current,
        target,
    })
    const s = setup([
        ready('two', [
            at('package.json', '18.2.0', '18.3.1'),
            at('web/package.json', '17.0.0', '17.0.2'),
        ]),
        ready('yarn', [at('package.json', '18.2.0', '18.3.1')]),
    ])
    const keep = (id: string, moved: ReturnType<typeof made>[]) =>
        keepShown(s.db, id, {
            attempt: 1,
            headSha: 'abc',
            files: [],
            moved,
            strength: 'strong',
            plan: { title: '', detail: '', evidence: null },
        })
    keep(s.ids[0] as string, [
        made('package.json', '^18.2.0', '^18.3.1'),
        made('web/package.json', '~17.0.0', '~17.0.2'),
    ])
    keep(s.ids[1] as string, [
        made('package.json', '^18.2.0', '^18.3.1'),
        made('yarn.lock', '18.2.0', '18.3.1'),
    ])
    const home = await s.get<Home>('/home')
    const said = new Map(
        home.needsYou.flatMap((need) =>
            [need, ...need.same].map(
                (each) => [each.changeId, each.versions] as const,
            ),
        ),
    )
    expect(s.ids.map((id) => said.get(id))).toEqual([
        'react from 18.2.0 to 18.3.1, react from 17.0.0 to 17.0.2 in web',
        'react from 18.2.0 to 18.3.1',
    ])
})

test('two updates of one app are told apart by what moves, and from which version to which', async () => {
    const ready = (
        subject: string,
        evidence: SeedFinding['evidence'],
        more: Partial<SeedFinding> = {},
    ): SeedFinding => ({
        ...update,
        detector: 'deps/outdated',
        kind: 'outdated',
        title: 'Update the building blocks',
        state: 'proposed',
        branch: 'b',
        subject,
        evidence,
        ...more,
    })
    const s = setup([
        ready('root', reactIn('package.json', '18.2.0', '18.3.1')),
        ready('web', reactIn('web/package.json', '18.2.0', '19.0.0')),
        ready('many', {
            packages: ['a', 'b', 'c', 'd', 'e'].map((name) => ({
                name,
                current: '1.0.0',
                target: '1.0.1',
            })),
        }),
        ready('made', reactIn('package.json', '17.0.0', '18.3.1')),
        ready(
            'flake',
            { input: 'nixpkgs', lastModified: '2025-10-01T08:00:00.000Z' },
            { kind: 'flake-input-stale' },
        ),
        ready(
            'bot',
            { updates: [{ name: 'zod', from: '3.22.0', to: '3.23.8' }] },
            { kind: 'bot-pr', fix: 'merge-pr' },
        ),
        ready('hole', {
            lockfile: 'bun.lock',
            packages: [
                { name: 'qs', installed: '6.5.2', fixedIn: '6.5.3' },
                { name: 'request', installed: '2.88.2', fixedIn: null },
            ],
        }),
        ready('other', { class: 'patch' }),
    ])
    // What was made stopped short of the newest.
    keepShown(s.db, s.ids[3] as string, {
        attempt: 1,
        headSha: 'abc',
        files: ['package.json'],
        moved: [
            {
                path: 'package.json',
                name: 'react',
                from: '17.0.0',
                to: '17.0.2',
            },
        ],
        strength: 'strong',
        plan: { title: '', detail: '', evidence: null },
    })
    const home = await s.get<Home>('/home')
    const said = new Map(
        home.needsYou.flatMap((need) =>
            [need, ...need.same].map(
                (each) => [each.changeId, each.versions] as const,
            ),
        ),
    )
    expect(s.ids.map((id) => said.get(id))).toEqual([
        'react from 18.2.0 to 18.3.1',
        'react from 18.2.0 to 19.0.0 in web',
        'a from 1.0.0 to 1.0.1, b from 1.0.0 to 1.0.1, c from 1.0.0 to 1.0.1 and 2 more',
        'react from 17.0.0 to 17.0.2',
        'nixpkgs from 2025-10-01 to the newest',
        'zod from 3.22.0 to 3.23.8',
        'qs from 6.5.2 to 6.5.3',
        null,
    ])
})

test('the same change on several apps is one question, answered for all or for some', async () => {
    const at = (app: string, more: Partial<SeedFinding> = {}): SeedFinding => ({
        ...update,
        detector: 'deps/updates',
        title: 'Update the building blocks',
        state: 'proposed',
        branch: 'b',
        app,
        ...more,
    })
    const s = setup(
        [
            at('lunchbox'),
            at('fern'),
            at('fern', { subject: 'made', fix: 'agent' }),
            at('lunchbox', { detector: 'ci/missing', subject: 'checks' }),
            at('fern', { detector: 'ci/missing', subject: 'checks' }),
        ],
        { running: true },
    )
    s.db.query("UPDATE apps SET focus = 'maintain'").run()
    const [mine, other, made, checks, theirs] = s.ids as [
        string,
        string,
        string,
        string,
        string,
    ]
    const home = await s.get<Home>('/home')
    expect(home.needsYou.map((n) => [n.changeId, n.same.length])).toEqual(
        expect.arrayContaining([
            [expect.any(String), 1],
            [made, 0],
        ]),
    )
    expect(home.needsYou).toHaveLength(2)
    expect(home.apps.map((app) => app.state)).toEqual(['calling', 'calling'])
    const { needsYou, ideas } = await s.get<Project>('/projects/lunchbox')
    expect(needsYou).toMatchObject([
        { changeId: mine, same: [{ projectId: 'fern', changeId: other }] },
    ])
    expect(ideas).toMatchObject([
        { changeId: checks, same: [{ changeId: theirs }] },
    ])

    expect((await s.send('/together', { ids: [] })).status).toBe(400)
    expect(await s.post('/together', { ids: [mine] })).toEqual({
        done: 1,
        refused: [],
    })
    expect(getFinding(s.db, mine)?.intent).toBe('approve')
    expect(getFinding(s.db, other)?.intent).toBeNull()
    expect(await s.post('/together', { ids: [mine, other] })).toMatchObject({
        done: 1,
        refused: [{ projectId: 'lunchbox' }],
    })
    expect(getFinding(s.db, other)?.intent).toBe('approve')
    expect(getFinding(s.db, made)?.intent).toBeNull()
})

test.each([
    [NOT_AS_SHOWN, 'Look at it again.'],
    [REDO.rule, 'One of your rules keeps part of it as it is'],
])('an update made anew is asked apart, with why: %s', async (why, words) => {
    const at = (app: string): SeedFinding => ({
        ...update,
        title: 'Update the building blocks',
        state: 'proposed',
        branch: 'b',
        app,
    })
    const s = setup([at('lunchbox'), at('fern')], { running: true })
    s.db.query("UPDATE apps SET focus = 'maintain'").run()
    const [mine, other] = s.ids as [string, string]
    expect((await s.get<Home>('/home')).needsYou).toHaveLength(1)
    patchChange(s.db, mine, { why })
    const { needsYou } = await s.get<Home>('/home')
    expect(needsYou).toHaveLength(2)
    expect(needsYou.find((n) => n.changeId === mine)).toMatchObject({
        madeAnew: true,
        same: [],
        why: expect.stringContaining(words),
    })
    expect(needsYou.find((n) => n.changeId === other)).toMatchObject({
        madeAnew: false,
        same: [],
    })
    expect(await s.post('/together', { ids: [mine, other] })).toMatchObject({
        done: 1,
        refused: [{ projectId: 'lunchbox' }],
    })
    expect(getFinding(s.db, mine)?.intent).toBeNull()
})

test('a yes to all covers what the page showed, and nothing made or found since', async () => {
    const at = (app: string): SeedFinding => ({
        ...update,
        title: 'Update the building blocks',
        state: 'proposed',
        branch: 'b',
        app,
    })
    const s = setup([at('lunchbox'), at('fern')], { running: true })
    s.db.query("UPDATE apps SET focus = 'maintain'").run()
    const [mine, other] = s.ids as [string, string]
    const make = (id: string, headSha: string): void => {
        const n = insertAttempt(s.db, {
            findingId: id,
            how: 'recipe',
            startedAt: new Date().toISOString(),
        })
        updateAttempt(s.db, id, n, { outcome: 'proposed', headSha })
    }
    make(mine, 'first')
    make(other, 'second')
    const [need] = (await s.get<Home>('/home')).needsYou
    const made = Object.fromEntries(
        [need!, ...need!.same].map((each) => [each.changeId, each.made]),
    )
    expect(made).toEqual({ [mine]: 'first', [other]: 'second' })
    make(mine, 'third')
    patchChange(s.db, other, ENDINGS.looksDifferent)
    expect(
        await s.post('/together', { ids: [mine, other], made }),
    ).toMatchObject({ done: 0 })
    patchChange(s.db, other, { failure: null, failureNext: null })
    expect(
        await s.post('/together', { ids: [mine, other], made }),
    ).toMatchObject({ done: 1, refused: [{ projectId: 'lunchbox' }] })
})

test('an app with nothing but extras to accept does not call', async () => {
    const s = setup([
        {
            ...update,
            detector: 'ci/missing',
            state: 'proposed',
            branch: 'b',
        },
    ])
    const home = await s.get<Home>('/home')
    expect(home.needsYou).toEqual([])
    expect(home.apps.find(({ id }) => id === 'lunchbox')?.state).toBe('resting')
})

test.each([
    ['no-app', { focus: null }, 'Choose an app to start'],
    [
        'no-ai',
        { ai: { signedIn: false } },
        'Sign in to Claude: until then only what needs no AI is done',
    ],
] as [string, Options, string][])(
    'home says why it is stopped: %s',
    async (reason, options, sentence) => {
        const { status } = await setup([], options).get<Home>('/home')
        expect(status.stoppedBecause).toBe(reason as never)
        expect(status.sentence).toBe(sentence)
    },
)

test('home says when the program is stopped, and promises nothing then', async () => {
    const s = setup([update], { running: false })
    const { status, apps } = await s.get<Home>('/home')
    expect(status).toMatchObject({ running: false, next: null })
    expect(status.sentence).toContain('is not running')
    expect(apps.find((a) => a.id === 'lunchbox')?.line).toContain('stopped')
})

test('the share of the week the owner allows stops the AI until the week ends', async () => {
    const s = setup([update])
    const resetsAt = '2026-03-14T00:00:00.000Z'
    recordAllowance(s.db, {
        engine: 'claude',
        span: 'week',
        usedPercent: 55,
        spentUsd: null,
        resetsAt,
        readAt: NOW.toISOString(),
    })
    expect((await s.get<Home>('/home')).status.stoppedBecause).toBeNull()
    const home = await s.post<Home>('/ai/stop', { percent: 50 })
    expect(home.ai).toMatchObject({
        stopAtPercent: 50,
        usedPercent: 55,
        resetsAt,
    })
    expect(home.status).toMatchObject({
        stoppedBecause: 'limit',
        next: { at: resetsAt },
    })
    for (const percent of [0, 101, 'all', null])
        expect((await s.send('/ai/stop', { percent })).status).toBe(400)
})

test('the daily amount of a key is written to the config and applies at once', async () => {
    const s = setup([update], { ai: { billing: 'key' } })
    startAgentRun(s.db, {
        engine: 'claude',
        purpose: 'fix',
        appId: 'lunchbox',
        model: 'TEST-model',
        at: NOW.toISOString(),
    })
    s.db.query('UPDATE agent_runs SET cost_usd = 2').run()
    const low = await s.post<Home>('/ai/daily', { usd: 1.5 })
    expect(low.ai.dailyUsd).toBe(1.5)
    expect(low.status.stoppedBecause).toBe('limit')
    const high = await s.post<Home>('/ai/daily', { usd: 7.256 })
    expect(high.ai.dailyUsd).toBe(7.26)
    expect(high.status.stoppedBecause).toBeNull()
    const config = readFileSync(
        join(s.home.env.XDG_CONFIG_HOME as string, 'config.toml'),
        'utf8',
    )
    expect(config).toContain('allowUnsandboxed = true')
    expect(config).toContain('dailyUsd = 7.26')
    for (const usd of [-1, 10_001, '5', null])
        expect((await s.send('/ai/daily', { usd })).status).toBe(400)
})

test('pausing everything and resuming answer the new home', async () => {
    const s = setup([update])
    const paused = await s.post<Home>('/home/pause')
    expect(paused.status).toMatchObject({
        stoppedBecause: 'paused',
        next: null,
    })
    expect(paused.apps.map((a) => a.state)).toEqual(['paused', 'paused'])
    const resumed = await s.post<Home>('/home/resume')
    expect(resumed.status.stoppedBecause).toBeNull()
})

test('an app: its job, freedom, rules and pause, each answering the new state', async () => {
    const s = setup([update])
    const project = await s.get<Project>('/projects/lunchbox')
    expect(project).toMatchObject({
        name: 'Lunchbox',
        focus: 'maintain',
        rules: [],
        pausedAt: null,
    })
    expect(project.coming).toMatchObject([{ id: s.ids[0], state: 'planned' }])
    expect(project.next?.sentence).toStartWith('Next for Lunchbox')
    const post = (action: string, body?: unknown) =>
        s.post<Project>(`/projects/lunchbox/${action}`, body)
    expect((await post('focus', { focus: 'fix' })).coming).toEqual([])
    expect((await post('freedom', { freedom: 'everything' })).freedom).toBe(
        'everything',
    )
    const rules = ['Never touch the prices', 'Keep it green']
    expect((await post('rules', { rules })).rules).toEqual(rules)
    expect(await post('pause')).toMatchObject({
        state: 'paused',
        pausedAt: NOW.toISOString(),
        next: null,
    })
    expect((await post('resume')).pausedAt).toBeNull()
    expect(
        await s.post<Project>('/projects/fern/start', { focus: 'build' }),
    ).toMatchObject({ focus: 'build', startedAt: NOW.toISOString() })
    expect(new Set(s.nudged)).toEqual(new Set(['lunchbox', 'fern']))
})

test('what the owner types becomes a change; an app not started takes none', async () => {
    const s = setup()
    const change = await s.post<Change>('/projects/lunchbox/ask', {
        text: 'Print the menu on a branch /of/basil',
    })
    expect(change).toMatchObject({
        what: 'Print the menu on a branch /of/basil',
        why: 'You asked for it.',
        kind: 'new',
        state: 'planned',
        asked: true,
        failure: null,
    })
    expect((await s.send('/projects/fern/ask', { text: 'x' })).status).toBe(409)
    expect((await s.send('/projects/lunchbox/ask', {})).status).toBe(400)
})

test('a change: its step, checks, cost and what can be done', async () => {
    const s = setup([
        {
            ...update,
            state: 'fixing',
            attempts: [
                {
                    n: 1,
                    how: 'recipe',
                    proofs: [
                        {
                            name: 'gate:proof',
                            ok: true,
                            detail: 'the 42 tests pass',
                            level: 'strong',
                        },
                    ],
                } as never,
            ],
        },
    ])
    const id = s.ids[0] as string
    expect((await s.get<Change>(`/changes/${id}`)).state).toBe('planned')
    const lock = acquireLock(join(s.state, 'work', 'lunchbox.lock'), new Date())
    cleanups.push(() => lock?.release())
    setStep(s.db, getFinding(s.db, id)!, 'checking', NOW)
    const change = await s.get<Change>(`/changes/${id}`)
    expect(change).toMatchObject({
        id,
        projectId: 'lunchbox',
        kind: 'update',
        state: 'working',
        proof: null,
        step: 'checking',
        stepStartedAt: NOW.toISOString(),
        costShare: null,
        canUndo: false,
    })
    expect(change.technical.title).toBe('3 updates in bun.lock')
    expect(sentences(change).filter((text) => !isPlain(text))).toEqual([])
})

test('a yes covers what the page showed, not what was made since', async () => {
    const s = setup([{ ...update, state: 'proposed', branch: 'b' }], {
        running: true,
    })
    const id = s.ids[0] as string
    const make = (headSha: string): void => {
        const n = insertAttempt(s.db, {
            findingId: id,
            how: 'recipe',
            startedAt: NOW.toISOString(),
        })
        updateAttempt(s.db, id, n, { outcome: 'proposed', headSha })
    }
    make('a'.repeat(40))
    const { made } = await s.get<Change>(`/changes/${id}`)
    make('b'.repeat(40))
    const late = await s.send(`/changes/${id}/online`, { made })
    expect(late.status).toBe(409)
    expect(getFinding(s.db, id)?.intent).toBeNull()
    const now = await s.get<Change>(`/changes/${id}`)
    await s.post(`/changes/${id}/online`, { made: now.made })
    expect(getFinding(s.db, id)?.intent).toBe('approve')
})

test('an idea is accepted or refused, once', async () => {
    const s = setup([idea, { ...idea, subject: 'other' }, update], {
        focus: 'build',
    })
    const [first, second, third] = s.ids as [string, string, string]
    await s.post<Change>(`/changes/${first}/accept`)
    expect(getChange(s.db, first).acceptedAt).toBe(NOW.toISOString())
    expect((await s.send(`/changes/${first}/accept`)).status).toBe(409)
    expect(
        (await s.post<Change>(`/changes/${second}/refuse`, { reason: 'no' }))
            .state,
    ).toBe('refused')
    expect((await s.send(`/changes/${second}/refuse`)).status).toBe(409)
    expect((await s.send(`/changes/${third}/accept`)).status).toBe(409)
    expect((await s.get<Home>('/home')).needsYou).toEqual([])
    const coming = (await s.get<Project>('/projects/lunchbox')).coming
    expect(coming.map((c) => c.id)).toEqual([first])
})

test('a question is answered once and its change goes back in line', async () => {
    const s = setup([update])
    const id = s.ids[0] as string
    const questionId = question(s.db, id)
    expect((await s.get<Change>(`/changes/${id}`)).state).toBe('question')
    expect((await s.send(`/changes/${id}/answer`, { questionId })).status).toBe(
        400,
    )
    const answered = await s.post<Change>(`/changes/${id}/answer`, {
        questionId,
        answer: 'Blue',
    })
    expect(answered.state).toBe('planned')
    expect(answered.question?.answer).toBe('Blue')
    expect(
        (await s.send(`/changes/${id}/answer`, { questionId, answer: 'Red' }))
            .status,
    ).toBe(409)
})

test('no to a failed change leaves nothing of the failure to act on', async () => {
    const s = setup([
        {
            ...update,
            subject: 'tried',
            state: 'gave_up',
            attempts: [{ how: 'agent', outcome: 'agent_failed' }],
            change: {
                failure: 'The AI did not finish the work. Nothing was changed.',
                failureNext: 'Ask it to try again, or say no to it.',
            },
        },
    ])
    expect(await s.post<Change>(`/changes/${s.ids[0]}/refuse`)).toMatchObject({
        state: 'refused',
        failure: null,
    })
})

test('putting online, undoing and trying again are taken at once and refused when they make no sense', async () => {
    const s = setup([
        { ...update, subject: 'ready', state: 'proposed', branch: 'b' },
        {
            ...update,
            subject: 'online',
            state: 'merged',
            mergedSha: 'abc',
            mergedAt: '2026-03-10T08:00:00.000Z',
        },
        { ...update, subject: 'tried', state: 'gave_up' },
        { ...update, subject: 'planned' },
    ])
    const [ready, online, tried, planned] = s.ids as [
        string,
        string,
        string,
        string,
    ]
    expect((await s.post<Change>(`/changes/${ready}/online`)).state).toBe(
        'going-online',
    )
    expect((await s.post<Change>(`/changes/${online}/undo`)).state).toBe(
        'undoing',
    )
    expect(getFinding(s.db, online)?.intent).toBe('undo')
    const again = await s.post<Change>(`/changes/${tried}/retry`)
    expect(again).toMatchObject({ state: 'planned', failure: null })
    for (const action of ['online', 'undo', 'retry']) {
        const refused = await s.send(`/changes/${planned}/${action}`)
        expect(refused.status).toBe(409)
        const { error } = (await refused.json()) as { error: string }
        expect(isPlain(error)).toBe(true)
    }
})

test('a change the watch rolled back can be tried again', async () => {
    const s = setup([{ ...update, state: 'reverted' }])
    const id = s.ids[0] as string
    expect((await s.get<Change>(`/changes/${id}`)).state).toBe('undone')
    const again = await s.post<Change>(`/changes/${id}/retry`)
    expect(again.state).toBe('planned')
    expect(getFinding(s.db, id)?.intent).toBe('fix')
})

test('a change answered after a failed try waits its turn again', async () => {
    const s = setup([{ ...update, state: 'needs_you' }])
    const id = s.ids[0] as string
    s.db.query('UPDATE findings SET attempts = 1 WHERE id = ?').run(id)
    const n = insertAttempt(s.db, {
        findingId: id,
        how: 'agent',
        startedAt: NOW.toISOString(),
    })
    updateAttempt(s.db, id, n, { outcome: 'question' })
    const questionId = askQuestion(s.db, id, 'Which one?', [], NOW)
    const answered = await s.post<Change>(`/changes/${id}/answer`, {
        questionId,
        answer: 'Blue',
    })
    expect(answered).toMatchObject({ state: 'planned', failure: null })
})

test('a setup refused for its web address adds no app', async () => {
    const s = setup([], { focus: null })
    const app = makeRepo({
        parent: join(s.home.path, 'code'),
        name: 'TEST-menu',
        files: { 'index.js': '1\n' },
    })
    const refused = await s.send('/setup/start', {
        path: app.path,
        focus: 'maintain',
        url: 'ftp://menu.example',
    })
    expect(refused.status).toBe(400)
    expect(listApps(s.db).map((a) => a.id)).toEqual(['fern', 'lunchbox'])
})

test('setup finds the apps of this machine and plans without starting anything', async () => {
    const s = setup([], { focus: null })
    const root = join(s.home.path, 'code')
    const app = makeRepo({
        parent: root,
        name: 'TEST-menu',
        files: { 'package.json': '{"name":"menu"}', 'index.js': '1\n' },
    })
    mkdirSync(join(root, 'notes'))
    const query = new URLSearchParams({ dir: root })
    const found = await s.get<Setup>(`/setup?${query}`)
    expect(found).toMatchObject({ needed: true, plan: null })
    expect(found.apps).toMatchObject([{ name: 'TEST-menu', projectId: null }])
    query.set('path', app.path)
    query.set('focus', 'build')
    const { plan } = await s.get<Setup>(`/setup?${query}`)
    expect(plan).toMatchObject({ focus: 'build', mostADay: 5 })
    expect(plan?.sentences.length).toBeGreaterThan(1)
    expect(sentences(plan?.sentences).every(isPlain)).toBe(true)
    expect(s.db.query('SELECT count(*) AS n FROM apps').get()).toEqual({ n: 2 })

    const started = await s.post<Project>('/setup/start', {
        path: app.path,
        focus: 'build',
        freedom: 'small',
        url: 'https://menu.example.org',
        rule: 'Never change the prices',
    })
    expect(started).toMatchObject({
        name: 'TEST-menu',
        focus: 'build',
        freedom: 'small',
        url: 'https://menu.example.org/',
        rules: ['Never change the prices'],
    })
    expect(requireApp(s.db, started.id).path).toBe(realpathSync(app.path))
    expect((await s.get<Setup>(`/setup?dir=${root}`)).needed).toBe(false)
    expect(s.nudged).toEqual([started.id])
    // Added a second time, it keeps what it may do alone.
    await s.post(`/projects/${started.id}/freedom`, { freedom: 'ask' })
    const again = { path: app.path, focus: 'fix', freedom: 'small' }
    expect(await s.post<Project>('/setup/start', again)).toMatchObject({
        id: started.id,
        focus: 'fix',
        freedom: 'ask',
    })
    for (const path of ['relative', '/does/not/exist', join(root, 'notes')])
        expect(
            (await s.send('/setup/start', { path, focus: 'fix' })).status,
        ).toBe(400)
})

const reports = (
    watcher: Detector['watcher'],
    found: Partial<RawFinding>[],
): Detector => ({
    id: `${watcher}/stub`,
    watcher,
    title: 'TEST check',
    applies: () => true,
    run: async () =>
        found.map((raw, n) => ({
            kind: 'stub',
            subject: String(n),
            severity: 'high',
            title: 'Something is wrong',
            fix: 'agent',
            detail: '',
            evidence: {},
            ...raw,
        })),
})

const said = (plan: Plan): string[] => plan.sentences.map((s) => s.sentence)

test('the plan names what the job will do with what a first look found', async () => {
    const detectors = [
        reports('security', [{}, {}, { fix: 'manual' }]),
        reports('deps', [{ title: 'Update 11 building blocks' }]),
    ]
    const s = setup([], { focus: null, detectors })
    const app = makeRepo({
        parent: s.home.path,
        name: 'TEST-menu',
        files: { 'package.json': '{"name":"menu"}' },
    })
    const planFor = async (focus: string) => {
        const query = new URLSearchParams({
            path: app.path,
            focus,
            dir: app.path,
        })
        return (await s.get<Setup>(`/setup?${query}`)).plan!
    }

    const maintain = await planFor('maintain')
    expect(said(maintain)).toEqual([
        'Close 2 security holes',
        'Repair whatever stops working',
        'Update 11 building blocks',
        'Show you what to do about 1 problem only you can solve',
    ])
    const fix = await planFor('fix')
    expect(said(fix).join()).toContain('Leave 2 security holes as found')
    expect(said(fix).join()).not.toContain('building blocks')
    const build = await planFor('build')
    expect(said(build)[1]).toContain('small ideas')
    for (const plan of [maintain, fix, build]) {
        expect(plan.sentences.length).toBeGreaterThanOrEqual(3)
        expect(plan.sentences.length).toBeLessThanOrEqual(5)
        expect(said(plan).every(isPlain)).toBe(true)
    }
    expect(s.db.query('SELECT count(*) AS n FROM apps').get()).toEqual({ n: 2 })
})

test('the plan says it adds checks, not that something broke', async () => {
    const missing: Detector = {
        ...reports('ci', [{ fix: 'deterministic' }]),
        id: 'ci/missing',
    }
    const s = setup([], { focus: null, detectors: [missing] })
    const app = makeRepo({
        parent: s.home.path,
        name: 'TEST-menu',
        files: { 'index.js': '1\n' },
    })
    const query = new URLSearchParams({ path: app.path, dir: app.path })
    const { plan } = await s.get<Setup>(`/setup?${query}`)
    expect(said(plan!)).toContain('Add checks that run each time it changes')
    expect(said(plan!).join()).not.toContain('stopped working')
})

test('the plan does not clear an app it could not check', async () => {
    const broken: Detector = {
        ...reports('security', []),
        run: async () => {
            throw new Error('the list of holes could not be read')
        },
    }
    const s = setup([], { focus: null, detectors: [broken] })
    const app = makeRepo({
        parent: s.home.path,
        name: 'TEST-menu',
        files: { 'package.json': '{"dependencies":{"left-pad":"1.3.0"}}' },
    })
    const query = new URLSearchParams({ path: app.path, dir: app.path })
    const { plan } = await s.get<Setup>(`/setup?${query}`)
    expect(said(plan!)[1]).toContain('could not be done')

    const page = makeRepo({
        parent: s.home.path,
        name: 'TEST-leaflet',
        files: { 'index.html': '<h1>Hi</h1>\n' },
    })
    const other = new URLSearchParams({ path: page.path, dir: page.path })
    const bare = await s.get<Setup>(`/setup?${other}`)
    expect(said(bare.plan!).join(' ')).not.toContain('security')
})

test('a missing scanner is one quiet line on the app, never its status nor a step', async () => {
    const unscanned: Detector = {
        ...reports('security', []),
        id: 'security/vuln',
        run: async () => {
            throw new Error('osv-scanner is not installed')
        },
    }
    const s = setup([], { focus: null, detectors: [unscanned] })
    const app = makeRepo({
        parent: s.home.path,
        name: 'TEST-menu',
        files: { 'index.js': '1\n' },
    })
    const query = new URLSearchParams({ path: app.path, dir: app.path })
    const { plan } = await s.get<Setup>(`/setup?${query}`)
    expect(said(plan!).join()).not.toMatch(/osv-scanner|[Ss]ecurity/)
    const { id } = await s.post<Project>('/setup/start', {
        path: app.path,
        focus: 'maintain',
    })
    s.db
        .query(
            "INSERT INTO runs (app_id, watcher, detector, started_at, ok, error) VALUES (?, 'security', 'security/vuln', ?, 0, 'osv-scanner is not installed')",
        )
        .run(id, NOW.toISOString())
    const project = await s.get<Project>(`/projects/${id}`)
    expect(project.notes).toContain(
        'Known security holes are not looked for: that takes osv-scanner, a free program to install on this computer.',
    )
    expect(project.notes.join()).not.toContain('gitleaks')
    expect(`${project.line} ${project.says}`).not.toContain('osv-scanner')
    s.db
        .query(
            "INSERT INTO runs (app_id, watcher, detector, started_at, ok, error) VALUES (?, 'security', 'security/secret', ?, 0, ?)",
        )
        .run(id, NOW.toISOString(), 'gitleaks is not installed')
    expect((await s.get<Project>(`/projects/${id}`)).notes.join()).toContain(
        'takes gitleaks, a free program to install',
    )
    const card = (await s.get<Home>('/home')).apps.find((a) => a.id === id)
    expect(card).toMatchObject({ state: 'resting', quiet: true })
})

async function readEvents(
    response: Response,
    count: number,
): Promise<{ id: number; sentence: string; changeId: string }[]> {
    const reader = response.body!.getReader()
    const decoder = new TextDecoder()
    let text = ''
    while ((text.match(/^data: /gm) ?? []).length < count) {
        const { value, done } = await reader.read()
        if (done) break
        text += decoder.decode(value)
    }
    await reader.cancel()
    return [...text.matchAll(/^data: (.*)$/gm)].map((m) =>
        JSON.parse(m[1] as string),
    )
}

test('the live feed replays from a number, then follows, for all or for one change', async () => {
    const s = setup()
    const one = createRequest(s.db, 'lunchbox', 'One', NOW)
    const two = createRequest(s.db, 'lunchbox', 'Two', NOW)
    setStep(s.db, getFinding(s.db, one)!, 'understanding', NOW)
    const past = await readEvents(await fetch(`${s.base}/api/live?after=0`), 3)
    expect(new Set(past.map((e) => e.changeId))).toEqual(new Set([one, two]))
    const live = await fetch(`${s.base}/api/live`)
    expect(live.headers.get('content-type')).toContain('text/event-stream')
    setStep(s.db, getFinding(s.db, two)!, 'changing', NOW)
    const [next] = await readEvents(live, 1)
    expect(next?.changeId).toBe(two)
    expect(next!.id).toBeGreaterThan(past.at(-1)!.id)
    const own = await readEvents(
        await fetch(`${s.base}/api/changes/${one}/live`, {
            headers: { 'last-event-id': '0' },
        }),
        2,
    )
    expect(own.every((e) => e.changeId === one)).toBe(true)
    expect((await fetch(`${s.base}/api/changes/nope/live`)).status).toBe(404)
})

test('pictures come from the home only', async () => {
    const s = setup()
    mkdirSync(join(s.state, 'pictures'), { recursive: true })
    writeFileSync(join(s.state, 'pictures', 'a.png'), 'x')
    writeFileSync(join(s.state, 'secret.png'), 'x')
    const picture = await fetch(`${s.base}/api/pictures/a.png`)
    expect(picture.headers.get('content-type')).toBe('image/png')
    for (const name of ['b.png', '..%2Fsecret.png', 'a.svg'])
        expect((await fetch(`${s.base}/api/pictures/${name}`)).status).toBe(404)
})

test('actions need the page, unknown things are said plainly, and visits are remembered', async () => {
    const s = setup([update])
    const bare = await fetch(`${s.base}/api/home/pause`, { method: 'POST' })
    expect(bare.status).toBe(403)
    for (const path of ['/projects/nope', '/changes/nope', '/home/x/y']) {
        const response = await fetch(`${s.base}/api${path}`)
        expect(response.status).toBe(404)
        const { error } = (await response.json()) as { error: string }
        expect(isPlain(error)).toBe(true)
    }
    expect(
        (await s.send('/projects/lunchbox/focus', { focus: 'x' })).status,
    ).toBe(400)
    expect((await s.send('/projects/lunchbox/nope')).status).toBe(404)
    await s.get('/home')
    expect(getMeta(s.db, 'visit_seen')).toBe(NOW.toISOString())
})

test('an unhealthy deploy is still online: it says so and can be undone, not refused', async () => {
    const s = setup([
        {
            ...update,
            state: 'needs_you',
            mergedSha: 'abc',
            events: [
                {
                    ts: '2026-03-10T08:00:00.000Z',
                    action: 'needs_you',
                    detail: { command: 'maintain undo abc' },
                },
            ],
        },
    ])
    const id = s.ids[0] as string
    s.db.query('UPDATE findings SET hold = 1 WHERE id = ?').run(id)
    const change = await s.get<Change>(`/changes/${id}`)
    expect(change).toMatchObject({ state: 'failed', canUndo: true })
    expect((await s.send(`/changes/${id}/refuse`)).ok).toBe(false)
    expect((await s.send(`/changes/${id}/undo`)).ok).toBe(true)
})

test('an hour is written the way the reader’s device writes it, the same in every sentence', async () => {
    const { db, base, post } = setup()
    const { id } = await post<Change>('/projects/lunchbox/ask', {
        text: 'Add a search box',
    })
    recordAllowance(db, {
        engine: 'claude',
        span: 'week',
        usedPercent: 70,
        spentUsd: null,
        resetsAt: '2026-03-10T21:30:00.000Z',
        readAt: NOW.toISOString(),
    })
    const says = async (clock: string): Promise<string[]> => {
        const read = async <T>(path: string) =>
            (await (
                await fetch(`${base}/api${path}`, {
                    headers: { 'x-clock': clock },
                })
            ).json()) as T
        const { status } = await read<Home>('/home')
        const project = await read<Project>('/projects/lunchbox')
        const change = await read<Change>(`/changes/${id}`)
        return [status.head, project.says ?? '', change.next ?? '']
    }
    for (const text of await says('12 America/New_York'))
        expect(text).toMatch(/5:30 pm/)
    for (const text of await says('24 Europe/Paris'))
        expect(text).toContain('22:30')
})

test('pausing, resuming and changing an app are told to every open page', async () => {
    const { db, post } = setup([update])
    const told = () =>
        db
            .query<{ kind: string; app_id: string | null }, []>(
                'SELECT kind, app_id FROM run_events ORDER BY id DESC LIMIT 1',
            )
            .get()
    await post('/home/pause')
    expect(told()).toEqual({ kind: 'state', app_id: null })
    await post('/projects/lunchbox/pause')
    expect(told()).toEqual({ kind: 'state', app_id: 'lunchbox' })
})

test('what is being worked on is never announced as next', async () => {
    const { get, state } = setup([{ ...update, state: 'fixing' }, update])
    const lock = acquireLock(join(state, 'work', 'lunchbox.lock'), NOW)
    cleanups.push(() => lock?.release())
    const { status } = await get<Home>('/home')
    expect(status.next?.projectId).not.toBe('lunchbox')
})

test('a title typed by the owner stays while the work is done', async () => {
    const { db, get, post } = setup()
    const { id } = await post<Change>('/projects/lunchbox/ask', {
        text: 'Add a search box',
    })
    db.query("UPDATE changes SET what = 'Search across menus'").run()
    db.query("UPDATE findings SET state = 'fixing' WHERE id = ?").run(id)
    expect((await get<Change>(`/changes/${id}`)).what).toBe('Add a search box')
})

const proof = (name: string, detail = '', level?: 'not-run'): Proof => ({
    name,
    ok: true,
    detail,
    durationMs: 1,
    ...(level ? { level } : {}),
})

test('the proof of a change says first what matters to its user', () => {
    const opens = proof('gate:start')
    const checks = proof('gate:proof', 'exit 0, 12 tests pass (baseline 12)')
    const rules = proof('gate:rules')
    expect(proofOf([rules, checks, opens], null)).toBe(
        'The app opens and its 12 checks pass.',
    )
    expect(
        proofOf(
            [proof('gate:bug'), checks, opens],
            'Nothing you can see has changed.',
        ),
    ).toBe(
        'The bug no longer happens, the app opens and its 12 checks pass. Nothing you can see has changed.',
    )
    const build = proof('gate:proof', 'bun run build passes')
    expect(proofOf([build], null)).toBe('The app builds.')
    expect(proofOf([build, opens], null)).toBe('The app opens.')
    expect(proofOf([proof('gate:proof', '1 tests pass')], null)).toBe(
        "The app's one check passes.",
    )
    expect(proofOf([proof('gate:proof', 'exit 0')], null)).toBe(
        "The app's own checks pass.",
    )
    expect(
        proofOf(
            [proof('gate:proof', '', 'not-run'), rules],
            'Nothing you can see has changed.',
        ),
    ).toBeNull()
    const clean = proof('gate:detector-clean', 'no longer reported')
    expect(proofOf([clean, opens], null)).toBe(
        'The problem is gone and the app opens.',
    )
    expect(proofOf([clean, opens], null, true)).toBe('The app opens.')
    expect(checksOf([clean], true)).toEqual([
        { name: 'The update is in place', result: 'yes' },
    ])
})

test('a folder without history and an address that answers nothing are said when chosen', async () => {
    const s = setup([], { focus: null })
    const root = join(s.home.path, 'code')
    const app = makeRepo({
        parent: root,
        name: 'TEST-menu',
        files: { 'index.js': '1\n' },
    })
    mkdirSync(join(root, 'notes'))
    mkdirSync(join(root, 'hollow', '.git'), { recursive: true })
    const found = await s.get<Setup>(
        `/setup?${new URLSearchParams({ dir: root })}`,
    )
    expect(found.apps.map((a) => a.name)).toEqual(['TEST-menu'])
    for (const name of ['notes', 'hollow']) {
        const refused = await s.send('/setup/choose', {
            address: join(root, name),
        })
        expect(refused.status).toBe(400)
        const { error } = (await refused.json()) as { error: string }
        expect(error).toMatch(/^This folder keeps no history/)
        expect(isPlain(error)).toBe(true)
    }
    const site = Bun.serve({
        port: 0,
        fetch: () => new Response('', { status: 500 }),
    })
    const open = `http://localhost:${site.port}`
    const choose = (url: string, sure = false) =>
        s.send('/setup/choose', {
            address: join(app.path, '.git/..'),
            url,
            sure,
        })
    const chosen = await choose(open)
    expect(await chosen.json()).toEqual({
        path: realpathSync(app.path),
        address: '',
        name: 'TEST-menu',
    })
    await site.stop(true)
    const silent = await choose(open)
    expect(silent.status).toBe(409)
    expect(await silent.text()).toContain(
        `${new URL(open).host} could not be opened`,
    )
    expect((await choose(open, true)).status).toBe(200)
    expect(listApps(s.db)).toHaveLength(2)

    const save = (sure: boolean) =>
        s.send('/projects/lunchbox/url', { url: open, sure })
    expect((await save(false)).status).toBe(409)
    expect(requireApp(s.db, 'lunchbox').url).toBeNull()
    expect((await save(true)).status).toBe(200)
    expect(requireApp(s.db, 'lunchbox').url).toBe(`${open}/`)
})

test('an app is removed, its files left alone, and can be chosen again', async () => {
    const s = setup([], { focus: null })
    const { path } = makeRepo({
        parent: join(s.home.path, 'code'),
        name: 'TEST-menu',
        files: { 'index.js': '1\n' },
    })
    const begin = () =>
        s.post<Project>('/setup/start', { path, focus: 'maintain' })
    const { id } = await begin()
    await s.post(`/projects/${id}/setting`, { name: 'API_URL', value: 'x' })
    await s.post(`/projects/${id}/ask`, { text: 'Add search' })
    expect(await s.post(`/projects/${id}/remove`)).toEqual({ removed: true })
    expect(listApps(s.db).map((a) => a.id)).toEqual(['fern', 'lunchbox'])
    expect(readFileSync(join(path, 'index.js'), 'utf8')).toBe('1\n')
    expect((await s.send(`/projects/${id}/remove`)).status).toBe(404)
    const again = await begin()
    expect(again.settings).toEqual([])
    expect(again.coming).toEqual([])
})

test('an app without checks of its own says so, and that they are being added', async () => {
    const s = setup([])
    const seen = async () =>
        (await s.get<Project>('/projects/lunchbox')).unproven
    expect(await seen()).toBeNull()
    noteOwnChecks(s.db, 'lunchbox', true)
    expect(await seen()).toBeNull()
    noteOwnChecks(s.db, 'lunchbox', false)
    const first = await seen()
    expect(first).toMatchObject({ opens: true, asked: null })
    const { id } = await s.post<Change>('/projects/lunchbox/ask', {
        text: first?.ask,
    })
    expect((await seen())?.asked).toBe(id)
})

const step = (name: string, ok = true, more: Partial<Proof> = {}): Proof => ({
    name,
    ok,
    detail: '',
    durationMs: 0,
    ...more,
})

test('the details name what was checked in plain words, and never what was not', () => {
    expect(
        checksOf([
            step('install'),
            step('baseline', false, { level: 'not-run' }),
            step('policy'),
            step('gate:paths'),
            step('gate:proof', true, { level: 'not-run' }),
            step('gate:detector-clean', true, {
                detail: 'a CI detector reads the remote runs: the post-merge watch checks it',
            }),
        ]),
    ).toEqual([
        { name: 'The app installs', result: 'yes' },
        { name: 'Checks of its own', result: 'none' },
    ])
    expect(checksOf([step('gate:proof', true, { level: 'amber' })])).toEqual([
        {
            name: "The app's own checks fail no more than before",
            result: 'yes',
        },
    ])
    const red = checksOf([step('gate:paths', false), step('hands', false)])
    expect(red).toEqual([
        {
            name: 'Only the files it may touch were changed',
            result: 'no',
        },
    ])
    expect(
        proofOf(
            [
                step('gate:detector-clean', true, {
                    detail: 'a CI detector reads the remote runs: x',
                }),
            ],
            null,
        ),
    ).toBeNull()
})

test('what a change used is told in dollars only with a key', async () => {
    for (const [billing, costUsd] of [
        ['plan', null],
        ['key', 0.4],
    ] as const) {
        const s = setup([{ ...update, state: 'proposed', branch: 'b' }], {
            ai: { billing },
        })
        const run = startAgentRun(s.db, {
            appId: 'lunchbox',
            changeId: s.ids[0] as string,
            purpose: 'fix',
            engine: 'claude',
            model: 'opus',
            at: NOW.toISOString(),
        })
        s.db.query('UPDATE agent_runs SET cost_usd = 0.4 WHERE id = ?').run(run)
        const change = await s.get<Change>(`/changes/${s.ids[0]}`)
        expect(change.costUsd).toBe(costUsd)
        expect(change.technical.runs).toMatchObject([
            { purpose: 'Repairing', told: false },
        ])
    }
})

test('an app about to be looked over again says so', async () => {
    const s = setup([])
    const lock = acquireLock(daemonLockPath(s.state), NOW)
    cleanups.push(() => lock?.release())
    s.db.run(
        "INSERT INTO runs (app_id, watcher, detector, started_at, finished_at, ok, found) VALUES ('lunchbox', 'deps', 'deps/seed', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', 1, 0)",
    )
    const { says } = await s.get<Project>('/projects/lunchbox')
    expect(says).toBe('It looks for problems again in a moment.')
})

test('a fault of the program is told in plain words', async () => {
    const s = setup([])
    s.db.close()
    for (const path of ['/healthz', '/api/home']) {
        const failed = await fetch(s.base + path)
        expect(failed.status).toBe(500)
        expect(await failed.json()).toEqual({
            error: 'Something went wrong. Try again in a moment',
        })
    }
})
