import { expect, test } from 'bun:test'
import { startServer } from '../src/api/server.ts'
import type {
    EventsResponse,
    FindingDetail,
    InboxResponse,
} from '../src/api/types.ts'
import { fakeCtx } from '../src/core/ctx.ts'
import { openDb } from '../src/core/db.ts'
import { seedDb } from './seed.ts'

const NOW = new Date('2026-03-10T12:00:00.000Z')
const hoursAgo = (h: number) =>
    new Date(NOW.getTime() - h * 3600_000).toISOString()

function setup(token: string | null = null, host = '127.0.0.1') {
    const db = openDb(':memory:')
    const ids = seedDb(db, {
        apps: [{ id: 'one' }, { id: 'two' }, { id: 'quiet' }],
        runs: [
            {
                app: 'one',
                watcher: 'ci',
                finishedAt: new Date(NOW.getTime() - 5 * 60_000).toISOString(),
            },
            {
                app: 'one',
                watcher: 'deps',
                finishedAt: hoursAgo(30),
                ok: false,
                error: 'boom',
            },
        ],
        findings: [
            { app: 'one', state: 'proposed', title: 'proposed' },
            {
                app: 'one',
                state: 'needs_you',
                title: 'needs you',
                severity: 'low',
            },
            {
                app: 'one',
                title: 'manual medium',
                fix: 'manual',
                severity: 'medium',
            },
            { app: 'one', title: 'manual low', fix: 'manual', severity: 'low' },
            {
                app: 'one',
                title: 'auto medium',
                fix: 'deterministic',
                severity: 'medium',
            },
            {
                app: 'two',
                watcher: 'review',
                kind: 'idea',
                title: 'idea',
                severity: 'info',
                fix: 'feature',
            },
            {
                app: 'two',
                state: 'merged',
                title: 'merged recently',
                mergedAlone: true,
                mergedAt: hoursAgo(5),
                events: [
                    {
                        ts: hoursAgo(5),
                        action: 'merged',
                        detail: { to: 'merged' },
                    },
                ],
                attempts: [
                    { how: 'recipe', costUsd: 0.42, startedAt: hoursAgo(5) },
                ],
            },
            {
                app: 'two',
                state: 'merged',
                title: 'merged after approval',
                mergedAt: hoursAgo(3),
            },
            {
                app: 'two',
                state: 'merged',
                title: 'merged long ago',
                mergedAlone: true,
                mergedAt: hoursAgo(24 * 9),
                events: [
                    {
                        ts: hoursAgo(24 * 9),
                        action: 'merged',
                        detail: { to: 'merged' },
                    },
                ],
            },
        ],
    })
    const server = startServer({
        env: {
            db,
            ctx: fakeCtx({ now: NOW }),
            configDir: '/nonexistent',
            version: '1',
            home: '/nonexistent',
        },
        port: 0,
        host,
        uiDir: null,
        token,
    })
    const base = `http://127.0.0.1:${server.port}`
    const post = (
        path: string,
        body?: unknown,
        headers: Record<string, string> = {},
    ) =>
        fetch(base + path, {
            method: 'POST',
            headers: { 'x-maintain': '1', origin: base, ...headers },
            body: body === undefined ? undefined : JSON.stringify(body),
        })
    return { db, ids, server, base, post }
}

test('the inbox lists what waits, what was done alone and the footer', async () => {
    const { server, base } = setup()
    try {
        const inbox = (await (
            await fetch(`${base}/api/inbox`)
        ).json()) as InboxResponse
        expect(inbox.proposed.map((i) => i.title)).toEqual(['proposed'])
        expect(inbox.needsYou.map((i) => i.title).toSorted()).toEqual([
            'idea',
            'manual medium',
            'needs you',
        ])
        expect(inbox.needsYou.find((i) => i.title === 'idea')?.idea).toBe(true)
        expect(inbox.count).toBe(4)
        expect(inbox.done.map((i) => i.title)).toEqual(['merged recently'])
        expect(inbox.apps).toEqual({ total: 3, quiet: 1 })
        expect(inbox.footer.spendToday).toBe(0.42)
        expect(inbox.footer.lastScan).toBe(
            new Date(NOW.getTime() - 5 * 60_000).toISOString(),
        )
        expect(inbox.footer.paused).toBe(false)
    } finally {
        server.stop(true)
    }
})

test('dismiss keeps its reason, reject and undo log theirs, and a pending intent can be cancelled', async () => {
    const { db, ids, server, base, post } = setup()
    try {
        const [proposed, , manual] = ids as [string, string, string]
        const dismissed = (await (
            await post(`/api/findings/${manual}/dismiss`, {
                reason: ' it is a fixture ',
            })
        ).json()) as { finding: FindingDetail }
        expect(dismissed.finding.dismissReason).toBe('it is a fixture')
        const reopened = (await (
            await post(`/api/findings/${manual}/reopen`)
        ).json()) as {
            finding: FindingDetail
        }
        expect(reopened.finding.dismissReason).toBeNull()

        expect(
            (
                await post(`/api/findings/${proposed}/reject`, {
                    reason: 'too big',
                })
            ).status,
        ).toBe(200)
        const events = (await (
            await fetch(`${base}/api/events?finding=${proposed}`)
        ).json()) as EventsResponse
        expect(events.events[0]?.detail).toMatchObject({
            intent: 'reject',
            reason: 'too big',
        })
        expect(
            (await post(`/api/findings/${proposed}/cancel-intent`)).status,
        ).toBe(200)
        expect(
            db.query('SELECT intent FROM findings WHERE id = ?').get(proposed),
        ).toEqual({ intent: null })
        expect(
            (await post(`/api/findings/${proposed}/cancel-intent`)).status,
        ).toBe(409)
        expect(
            (await post(`/api/findings/${manual}/dismiss`, { reason: 5 }))
                .status,
        ).toBe(400)
        expect(
            (
                await post(`/api/findings/${manual}/dismiss`, {
                    reason: 'x'.repeat(501),
                })
            ).status,
        ).toBe(400)
    } finally {
        server.stop(true)
    }
})

test('dismiss can lapse, and an idea can be approved or rejected before anything is built', async () => {
    const { db, ids, server, base, post } = setup()
    try {
        const [, , manual] = ids as [string, string, string]
        const lapsing = (await (
            await post(`/api/findings/${manual}/dismiss`, { for: '90d' })
        ).json()) as { finding: FindingDetail }
        expect(lapsing.finding.dismissUntil).toBe(
            new Date(NOW.getTime() + 90 * 86_400_000).toISOString(),
        )
        await post(`/api/findings/${manual}/reopen`)
        expect(
            (await post(`/api/findings/${manual}/dismiss`, { for: 'soon' }))
                .status,
        ).toBe(400)
        const inbox = (await (
            await fetch(`${base}/api/inbox`)
        ).json()) as InboxResponse
        const idea = inbox.needsYou.find((i) => i.idea)
        expect(idea?.fix).toBe('feature')
        expect((await post(`/api/findings/${idea?.id}/approve`)).status).toBe(
            200,
        )
        expect(
            db
                .query('SELECT intent FROM findings WHERE id = ?')
                .get(idea?.id as string),
        ).toEqual({ intent: 'approve' })
        await post(`/api/findings/${idea?.id}/cancel-intent`)
        expect(
            (
                await post(`/api/findings/${idea?.id}/reject`, {
                    reason: 'not now',
                })
            ).status,
        ).toBe(200)
        expect(
            db
                .query('SELECT intent_reason FROM findings WHERE id = ?')
                .get(idea?.id as string),
        ).toEqual({ intent_reason: 'not now' })
    } finally {
        server.stop(true)
    }
})

test('events page by cursor and filter by actor and app', async () => {
    const { server, base } = setup()
    try {
        const first = (await (
            await fetch(`${base}/api/events?limit=3`)
        ).json()) as EventsResponse
        expect(first.events).toHaveLength(3)
        expect(first.next).toBe(first.events[2]?.id ?? null)
        const second = (await (
            await fetch(`${base}/api/events?limit=3&before=${first.next}`)
        ).json()) as EventsResponse
        expect(second.events[0]?.id).toBeLessThan(first.next as number)
        const runner = (await (
            await fetch(`${base}/api/events?actor=runner&app=two`)
        ).json()) as EventsResponse
        expect(
            runner.events.every(
                (e) => e.actor === 'runner' && e.appId === 'two',
            ),
        ).toBe(true)
        expect(runner.events[0]?.findingTitle).toBeTruthy()
        expect((await fetch(`${base}/api/events?actor=nobody`)).status).toBe(
            400,
        )
    } finally {
        server.stop(true)
    }
})

test('an app detail lists its watchers with the last run, the next run and the last error', async () => {
    const { server, base } = setup()
    try {
        const { app } = (await (
            await fetch(`${base}/api/apps/one`)
        ).json()) as {
            app: {
                watchers: {
                    watcher: string
                    lastRun: string | null
                    nextRun: string | null
                    lastError: string | null
                }[]
            }
        }
        const ci = app.watchers.find((w) => w.watcher === 'ci')
        expect(ci?.nextRun).toBe(
            new Date(NOW.getTime() + 10 * 60_000).toISOString(),
        )
        expect(app.watchers.find((w) => w.watcher === 'deps')?.lastError).toBe(
            'boom',
        )
        expect(
            app.watchers.find((w) => w.watcher === 'review')?.lastRun,
        ).toBeNull()
    } finally {
        server.stop(true)
    }
})

test('off loopback the server needs a token, set as a cookie by /login', async () => {
    expect(() => setup(null, '0.0.0.0')).toThrow(/without a token/)
    const { server, base } = setup('s3cret', '0.0.0.0')
    try {
        expect((await fetch(`${base}/api/inbox`)).status).toBe(401)
        expect((await fetch(`${base}/`)).status).toBe(401)
        expect(
            (await fetch(`${base}/login?token=nope`, { redirect: 'manual' }))
                .status,
        ).toBe(401)
        const ok = await fetch(`${base}/login?token=s3cret`, {
            redirect: 'manual',
        })
        expect(ok.status).toBe(303)
        const cookie = (ok.headers.get('set-cookie') ?? '').split(
            ';',
        )[0] as string
        expect(
            (await fetch(`${base}/api/inbox`, { headers: { cookie } })).status,
        ).toBe(200)
        expect(
            (
                await fetch(`${base}/api/inbox`, {
                    headers: { cookie: 'maintain_token=wrong' },
                })
            ).status,
        ).toBe(401)
    } finally {
        server.stop(true)
    }
})
