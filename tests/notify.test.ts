import { afterEach, beforeEach, expect, test } from 'bun:test'
import { isPlain } from '../src/api/sentences.ts'
import { plain, plainReason } from '../src/notify/text.ts'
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
import { markBaselines } from '../src/notify/baseline.ts'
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
    markBaselines(db, new Date(2026, 2, 1))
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
        title: `Problem ${subject}`,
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
        'maintain: 1 thing needs you, 1 done, 1 did not work',
    )
    const lines = digest.message.body.split('\n')
    expect(
        lines.filter(
            (l) => !l.startsWith('-') && l !== '' && !l.startsWith(' '),
        ),
    ).toEqual(['Needs you', 'Done', 'Did not work', 'Also found'])
    expect(digest.message.body).toContain(
        `- toy: A change is ready for you: Problem p. https://m.example/#/changes/${proposed}`,
    )
    expect(digest.message.body).toContain(
        '- shop: A serious problem was found: Problem h.',
    )
    expect(digest.message.body).not.toMatch(
        /merged|finding s|\bfix to\b|proofs|\bopen\b/i,
    )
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
        title: 'shop: a serious problem was found',
        message: 'A serious problem was found: Problem leak.',
        priority: 4,
    })
    expect(ntfy.body.click).toMatch(
        /^https:\/\/maintain\.example\.org\/#\/changes\/[0-9a-f]{64}$/,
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
    expect(titles).toContain('toy: a change was undone')
})

test('immediate: an app with a job hears of a ready change and a question at once', async () => {
    const ctx = ctxAt(NOON)
    db.query("UPDATE apps SET focus = 'build' WHERE id = 'toy'").run()
    const ready = finding('toy', 'r', 'medium', NOON)
    walk(ready, ['queued', 'fixing', 'proposed'], NOON)
    const asked = finding('toy', 'q', 'medium', NOON)
    walk(asked, ['queued', 'fixing', 'needs_you'], NOON)
    const gone = finding('toy', 'm', 'medium', NOON)
    walk(gone, ['queued', 'fixing', 'proposed', 'merged'], NOON)
    ctx.advance(60_000)
    await notifyPhase.run(env(ctx))
    const titles = requests
        .filter((r) => r.url === '/')
        .map((r) => r.body.title)
    expect(titles.filter((t) => t === 'toy: a change is ready')).toHaveLength(1)
    expect(titles).toContain('toy: needs you')
    const digest = buildDigest(db, {
        cursor: 0,
        sinceIso: null,
        baseUrl: null,
    })
    expect(JSON.stringify(digest ?? null)).not.toContain('needs you')
})

test('digest is sent once a day at the set hour, skipping what was pushed at once', async () => {
    const early = new Date(2026, 2, 2, 8, 0)
    const ctx = ctxAt(early)
    const proposed = finding('toy', 'p', 'medium', early)
    walk(proposed, ['queued', 'fixing', 'proposed'], early)
    finding('shop', 'leak', 'critical', early)
    await notifyPhase.run(env(ctx))
    expect(
        requests.filter((r) => r.body.title === 'maintain: 1 thing needs you'),
    ).toHaveLength(0)
    ctx.setNow(NOON)
    await notifyPhase.run(env(ctx))
    const digests = requests.filter(
        (r) => r.url === '/' && r.body.title === 'maintain: 1 thing needs you',
    )
    expect(digests).toHaveLength(1)
    expect(digests[0]!.body.message).not.toContain('leak')
    ctx.advance(60_000)
    await notifyPhase.run(env(ctx))
    expect(
        requests.filter(
            (r) =>
                r.url === '/' && r.body.title === 'maintain: 1 thing needs you',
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
    ).toEqual(['maintain is running'])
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

function unbaseline(): void {
    db.query("DELETE FROM meta WHERE key LIKE 'baseline%'").run()
}

const titles = (): string[] =>
    requests.filter((r) => r.url === '/').map((r) => r.body.title)

test('baseline: what the first scan finds is never pushed at once, and the first digest has one line per app and three things to look at', async () => {
    unbaseline()
    const early = new Date(2026, 2, 2, 8, 0)
    const ctx = ctxAt(early)
    for (const n of [1, 2, 3, 4, 5])
        finding('shop', `old${n}`, n === 1 ? 'critical' : 'high', early)
    finding('toy', 'old', 'low', early)
    await notifyPhase.run(env(ctx))
    expect(titles()).toEqual([])
    ctx.setNow(NOON)
    await notifyPhase.run(env(ctx))
    expect(titles()).toEqual(['maintain: now looking after 2 apps'])
    const body = requests.find((r) => r.url === '/')!.body.message as string
    expect(body).toContain('Now looked after')
    expect(body).toContain(
        '- shop: 5 things to take care of, some of them serious.',
    )
    expect(body).toContain('- toy: 1 thing to take care of.')
    const worth = body.split('Worth a look first\n')[1]!.split('\n\n')[0]!
    expect(worth.split('\n')).toHaveLength(3)
    expect(worth.split('\n')[0]).toContain('shop: Problem old1.')
    ctx.advance(60_000)
    finding('shop', 'fresh', 'critical', ctx.now())
    await notifyPhase.run(env(ctx))
    expect(titles()).toContain('shop: a serious problem was found')
})

test('immediate pushes of one tick are grouped per app', async () => {
    const ctx = ctxAt(NOON)
    for (const n of [1, 2, 3, 4, 5, 6, 7])
        finding('shop', `leak${n}`, 'critical', NOON)
    finding('toy', 'lone', 'critical', NOON)
    await notifyPhase.run(env(ctx))
    const sent = requests.filter((r) => r.url === '/').map((r) => r.body)
    expect(sent.map((b) => b.title).toSorted()).toEqual([
        'shop: 7 serious problems were found',
        'toy: a serious problem was found',
    ])
    const group = sent.find((b) => b.title.startsWith('shop'))!
    expect(group.message.split('\n')).toHaveLength(6)
    expect(group.message).toContain('And 2 more.')
    expect(group.click).toBe('https://maintain.example.org/#/apps/shop')
    const before = requests.length
    ctx.advance(60_000)
    await notifyPhase.run(env(ctx))
    expect(requests.length).toBe(before)
})

test('digest: ranked by severity then tier, five lines a section, then "and N more" with the web address', () => {
    const at = new Date('2026-03-02T08:00:00Z')
    finding('toy', 'a', 'high', at)
    finding('shop', 'b', 'high', at)
    finding('toy', 'c', 'critical', at)
    for (const n of [1, 2, 3, 4, 5, 6, 7, 8])
        finding(n % 2 ? 'toy' : 'shop', `h${n}`, 'high', at)
    const digest = buildDigest(db, {
        cursor: 0,
        sinceIso: null,
        baseUrl: 'https://m.example',
        tierOf: (id) => (id === 'shop' ? 'prod' : 'side'),
    })!
    const lines = digest.message.body.split('\n')
    const start = lines.indexOf('Also found')
    expect(lines[start + 1]).toContain(
        'toy: A serious problem was found: Problem c.',
    )
    expect(lines[start + 2]).toContain('shop: A serious problem was found')
    expect(
        lines.slice(start + 1, start + 6).every((l) => l.startsWith('- ')),
    ).toBe(true)
    expect(lines[start + 6]).toBe('  and 6 more: https://m.example/')
})

test('plain words: no advisory id, no "proofs passed"', () => {
    const at = new Date('2026-03-02T08:00:00Z')
    const raw: RawFinding = {
        kind: 'k',
        subject: 'adv',
        severity: 'high',
        title: 'lodash is vulnerable (GHSA-35jh-r3h4-6jhm)',
        detail: 'x',
        evidence: null,
        fix: 'agent',
    }
    upsertDetected(db, 'shop', 'security', 'security/x', raw, at)
    const digest = buildDigest(db, {
        cursor: 0,
        sinceIso: null,
        baseUrl: null,
    })!
    expect(digest.message.body).toContain(
        'shop: A serious problem was found: lodash is vulnerable.',
    )
    expect(digest.message.body).not.toMatch(/GHSA|proofs passed|\(\)/)
})

test('checks that could not run make one line, with the commonest reason', () => {
    const at = '2026-03-02T08:00:00Z'
    const run = db.query(
        "INSERT INTO runs (app_id, watcher, detector, started_at, ok, error) VALUES (?, 'ci', ?, ?, 0, ?)",
    )
    run.run('shop', 'ci/red', at, 'gh is not logged in: run `gh auth login`')
    run.run('toy', 'ci/red', at, 'gh is not logged in: run `gh auth login`')
    run.run('toy', 'ci/stale', at, 'gh is not logged in: run `gh auth login`')
    run.run('toy', 'deps/x', at, 'boom')
    const digest = buildDigest(db, {
        cursor: 0,
        sinceIso: null,
        baseUrl: null,
    })!
    expect(digest.message.body).toContain(
        '3 checks could not run on 2 apps: GitHub is not signed in (and 1 other reason).',
    )
    expect(digest.message.title).toBe('maintain: some checks could not run')
})

test('the first heartbeat does not use up the day: a digest still goes out that day', async () => {
    const ctx = ctxAt(NOON)
    await notifyPhase.run(env(ctx))
    expect(titles()).toEqual(['maintain is running'])
    ctx.advance(60_000)
    const proposed = finding('toy', 'p', 'medium', ctx.now())
    walk(proposed, ['queued', 'fixing', 'proposed'], ctx.now())
    await notifyPhase.run(env(ctx))
    expect(titles()).toEqual([
        'maintain is running',
        'maintain: 1 thing needs you',
    ])
})

test('nothing a program printed reaches a notification', () => {
    for (const printed of [
        'No package sources found, --help for usage information. (osv-scanner exit 128)',
        'npm error code ERESOLVE',
        'exited with code 2',
        'the list could not be read',
    ])
        expect(plainReason(printed)).toBe('something went wrong on the way')
    for (const said of ['try --help', 'it ended: exit 128', 'run npm first'])
        expect(isPlain(said)).toBe(false)
    expect(isPlain('Move to Node.js 22 - it gets security repairs')).toBe(true)
})

test('plainReason names a missing tool in plain words', () => {
    expect(
        plainReason(
            'gitleaks could not run (Executable not found in $PATH: "gitleaks"): install it',
        ),
    ).toBe('gitleaks is not installed')
})

test('a file name that starts with a dot keeps its space', () => {
    expect(plain('No .gitignore at the top of the app')).toBe(
        'No .gitignore at the top of the app',
    )
    expect(plain('Update left-pad (CVE-2026-1234) , then .env .')).toBe(
        'Update left-pad, then .env.',
    )
})
