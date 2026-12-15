import { afterEach, beforeEach, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { type Db, openDb } from '../src/core/db.ts'
import {
    type RawFinding,
    transition,
    upsertDetected,
} from '../src/core/finding.ts'
import { fingerprint } from '../src/core/finding.ts'
import { DAY_MS } from '../src/core/settings.ts'
import { notifyPhase } from '../src/notify/phase.ts'
import { buildDigest } from '../src/notify/digest.ts'
import type { TickEnv } from '../src/daemon/types.ts'
import { type FakeCtx, fakeCtx } from './kit.ts'
import { seedDb } from './seed.ts'

let dir: string
let db: Db
let requests: { url: string; auth: string | null; body: any }[]
let status: number
let server: Bun.Server<undefined>

beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'maintain-notify-'))
    db = openDb(join(dir, 'maintain.db'))
    requests = []
    status = 200
    server = Bun.serve({
        port: 0,
        async fetch(request) {
            requests.push({
                url: new URL(request.url).pathname,
                auth: request.headers.get('authorization'),
                body: await request.json(),
            })
            return new Response('ok', { status })
        },
    })
    seedDb(db, { apps: [{ id: 'shop', tier: 'prod' }, { id: 'toy' }] })
})
afterEach(async () => {
    await server.stop(true)
    db.close()
    rmSync(dir, { recursive: true, force: true })
})

const NOON = new Date(2026, 2, 2, 12, 0)

function config(extra = ''): string {
    return `[web]\nbaseUrl = "https://maintain.example.org"\n[notify]\ndigestHour = 9\nheartbeat = true\n[notify.ntfy]\nurl = "http://127.0.0.1:${server.port}"\ntopic = "maintain"\ntokenFile = "/secret/token"\n[notify.webhook]\nurl = "http://127.0.0.1:${server.port}/hook"\n${extra}`
}

function ctxAt(at: Date): FakeCtx {
    const ctx = fakeCtx({
        now: at,
        files: {
            [join(dir, 'config', 'config.toml')]: config(),
            '/secret/token': 'tk_secret\n',
        },
    })
    ctx.fetch = (input, init) => fetch(input, init)
    return ctx
}

function env(ctx: FakeCtx): TickEnv {
    return {
        db,
        ctx,
        home: dir,
        configDir: join(dir, 'config'),
        detectors: [],
        stop: () => false,
        load: () => ({ load1: 0, cpus: 4 }),
    }
}

function finding(
    app: string,
    subject: string,
    severity: RawFinding['severity'],
    at: Date,
): string {
    const raw: RawFinding = {
        kind: 'k',
        subject,
        severity,
        title: `Finding ${subject}`,
        detail: `Detail of ${subject}.\nSecond line.`,
        evidence: null,
        fix: 'agent',
    }
    upsertDetected(db, app, 'security', 'security/x', raw, at)
    return fingerprint(app, 'security/x', 'k', subject)
}

function walk(
    id: string,
    states: (
        | 'queued'
        | 'fixing'
        | 'proposed'
        | 'merged'
        | 'needs_you'
        | 'gave_up'
        | 'reverted'
    )[],
    at: Date,
    actor: 'runner' | 'user' = 'runner',
): void {
    for (const state of states) transition(db, id, state, { actor, now: at })
}

test('digest: sections in order, with links, counts and one line of totals', () => {
    const at = new Date('2026-03-02T08:00:00Z')
    const proposed = finding('toy', 'p', 'medium', at)
    walk(proposed, ['queued', 'fixing', 'proposed'], at)
    const merged = finding('shop', 'm', 'low', at)
    walk(merged, ['queued', 'fixing', 'merged'], at)
    const failed = finding('toy', 'f', 'medium', at)
    walk(failed, ['queued', 'fixing', 'gave_up'], at)
    finding('shop', 'h', 'high', at)
    finding('toy', 'quiet', 'low', at)
    const digest = buildDigest(db, {
        cursor: 0,
        sinceIso: null,
        baseUrl: 'https://m.example',
    })!
    expect(digest.message.title).toBe(
        'maintain: 1 needs you, 1 merged, 1 failed',
    )
    const lines = digest.message.body.split('\n')
    expect(
        lines.filter(
            (l) => !l.startsWith('-') && l !== '' && !l.startsWith(' '),
        ),
    ).toEqual([
        'Needs you',
        'Merged alone',
        'Failed',
        'New high or critical findings',
        '4 open · 5 new · 1 merged · 1 failed',
    ])
    expect(digest.message.body).toContain(
        `- toy: fix to approve: Finding p (Detail of p.) https://m.example/#/f/${proposed}`,
    )
    expect(digest.message.body).toContain('- shop: new high: Finding h')
})

test('digest: nothing changed means no message', () => {
    expect(
        buildDigest(db, { cursor: 0, sinceIso: null, baseUrl: null }),
    ).toBeNull()
    const at = new Date('2026-03-02T08:00:00Z')
    finding('toy', 'quiet', 'low', at)
    const first = buildDigest(db, { cursor: 0, sinceIso: null, baseUrl: null })
    expect(first).toBeNull()
})

test('immediate: a new critical goes to ntfy and the webhook once, never twice', async () => {
    const ctx = ctxAt(NOON)
    finding('shop', 'leak', 'critical', NOON)
    await notifyPhase.run(env(ctx))
    const ntfy = requests.find(
        (r) => r.url === '/' && r.body.topic === 'maintain',
    )!
    expect(ntfy.auth).toBe('Bearer tk_secret')
    expect(ntfy.body).toMatchObject({
        title: 'shop: new critical finding',
        message: 'Finding leak\nDetail of leak.',
        priority: 4,
    })
    expect(ntfy.body.click).toMatch(
        /^https:\/\/maintain\.example\.org\/#\/f\/[0-9a-f]{64}$/,
    )
    expect(requests.find((r) => r.url === '/hook')!.body).toMatchObject({
        kind: 'immediate',
        priority: 'high',
    })
    const before = requests.length
    ctx.advance(60_000)
    await notifyPhase.run(env(ctx))
    expect(requests.length).toBe(before)
    expect(
        db
            .query('SELECT COUNT(*) AS n FROM notifications WHERE reason = ?')
            .get('critical'),
    ).toEqual({ n: 1 })
})

test('immediate: needs_you pushes only on prod, a revert pushes anywhere', async () => {
    const ctx = ctxAt(NOON)
    const toy = finding('toy', 'a', 'medium', NOON)
    walk(toy, ['queued', 'fixing', 'needs_you'], NOON)
    await notifyPhase.run(env(ctx))
    expect(
        requests.filter((r) => r.body.title === 'toy: needs you'),
    ).toHaveLength(0)
    const shop = finding('shop', 'b', 'medium', NOON)
    walk(shop, ['queued', 'fixing', 'needs_you'], NOON)
    const reverted = finding('toy', 'c', 'medium', NOON)
    walk(reverted, ['queued', 'fixing', 'merged', 'reverted'], NOON)
    ctx.advance(60_000)
    await notifyPhase.run(env(ctx))
    const titles = requests
        .filter((r) => r.url === '/')
        .map((r) => r.body.title)
    expect(titles).toContain('shop: needs you')
    expect(titles).toContain('toy: a merged fix was reverted')
})

test('digest is sent once a day at the set hour, skipping what was pushed at once', async () => {
    const early = new Date(2026, 2, 2, 8, 0)
    const ctx = ctxAt(early)
    const proposed = finding('toy', 'p', 'medium', early)
    walk(proposed, ['queued', 'fixing', 'proposed'], early)
    finding('shop', 'leak', 'critical', early)
    await notifyPhase.run(env(ctx))
    expect(
        requests.filter((r) => r.body.title === 'maintain: 1 needs you'),
    ).toHaveLength(0)
    ctx.setNow(NOON)
    await notifyPhase.run(env(ctx))
    const digests = requests.filter(
        (r) => r.url === '/' && r.body.title === 'maintain: 1 needs you',
    )
    expect(digests).toHaveLength(1)
    expect(digests[0]!.body.message).not.toContain('leak')
    ctx.advance(60_000)
    await notifyPhase.run(env(ctx))
    expect(
        requests.filter(
            (r) => r.url === '/' && r.body.title === 'maintain: 1 needs you',
        ),
    ).toHaveLength(1)
})

test('a failed send is retried on the next tick and recorded', async () => {
    const ctx = ctxAt(NOON)
    finding('shop', 'leak', 'critical', NOON)
    status = 500
    await notifyPhase.run(env(ctx))
    expect(
        db
            .query(
                'SELECT attempts, last_error, sent_at FROM notifications WHERE reason = ?',
            )
            .get('critical'),
    ).toMatchObject({ attempts: 1, sent_at: null })
    status = 200
    ctx.advance(60_000)
    await notifyPhase.run(env(ctx))
    expect(
        db
            .query(
                'SELECT attempts, sent_at IS NOT NULL AS sent FROM notifications WHERE reason = ?',
            )
            .get('critical'),
    ).toEqual({ attempts: 2, sent: 1 })
    const actions = db
        .query<{ action: string }, []>(
            "SELECT action FROM events WHERE action LIKE 'notif%'",
        )
        .all()
        .map((e) => e.action)
    expect(actions).toEqual(['notify_failed', 'notified'])
})

test('heartbeat: an alive line only when there was nothing to say, once a week', async () => {
    const ctx = ctxAt(NOON)
    await notifyPhase.run(env(ctx))
    expect(
        requests.filter((r) => r.url === '/').map((r) => r.body.title),
    ).toEqual(['maintain is alive'])
    ctx.advance(DAY_MS)
    await notifyPhase.run(env(ctx))
    ctx.advance(DAY_MS)
    await notifyPhase.run(env(ctx))
    expect(requests.filter((r) => r.url === '/')).toHaveLength(1)
    ctx.advance(6 * DAY_MS)
    await notifyPhase.run(env(ctx))
    expect(requests.filter((r) => r.url === '/')).toHaveLength(2)
})

test('no channel configured: the phase does nothing', async () => {
    const ctx = fakeCtx({ now: NOON })
    expect(await notifyPhase.run(env(ctx))).toEqual({ did: [] })
})
