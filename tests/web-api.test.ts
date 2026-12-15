import { expect, test } from 'bun:test'
import { startServer } from '../src/api/server.ts'
import type {
    EventsResponse,
    FindingDetail,
    InboxResponse,
} from '../src/api/types.ts'
import { fakeCtx } from '../src/core/ctx.ts'
import { openDb } from '../src/core/db.ts'
import { holdDaemon, makeHome } from './kit.ts'
import { seedDb } from './seed.ts'

const NOW = new Date('2026-03-10T12:00:00.000Z')
const hoursAgo = (h: number) =>
    new Date(NOW.getTime() - h * 3600_000).toISOString()

function setup(
    token: string | null = null,
    host = '127.0.0.1',
    daemon = true,
    onLink?: (path: string) => void,
) {
    const home = makeHome().path
    if (daemon) holdDaemon(home)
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
    const ctx = fakeCtx({ now: NOW })
    const server = startServer({
        env: {
            db,
            ctx,
            configDir: '/nonexistent',
            version: '1',
            home,
        },
        port: 0,
        host,
        uiDir: null,
        token,
        onLink,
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
    return { db, ids, server, base, post, ctx }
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
        expect(inbox.rest).toEqual({ findings: 2, apps: 1 })
        expect(inbox.daemon.running).toBe(true)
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

const form = (token: string) => ({
    method: 'POST',
    redirect: 'manual' as const,
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ token }).toString(),
})

async function sessionCookie(base: string, token: string): Promise<string> {
    const ok = await fetch(`${base}/login`, form(token))
    expect(ok.status).toBe(303)
    return (ok.headers.get('set-cookie') ?? '').split(';')[0] as string
}

test('off loopback the server needs a token', () => {
    expect(() => setup(null, '0.0.0.0')).toThrow(/without a token/)
})

test('a token set on loopback is required too, and POST /login gives a session cookie', async () => {
    const { server, base } = setup('s3cret')
    try {
        expect((await fetch(`${base}/api/inbox`)).status).toBe(401)
        const locked = await fetch(`${base}/`)
        expect(locked.status).toBe(401)
        expect(await locked.text()).toContain('href="/login"')
        const cookie = await sessionCookie(base, 's3cret')
        expect(
            (await fetch(`${base}/api/inbox`, { headers: { cookie } })).status,
        ).toBe(200)
        expect(
            (
                await fetch(`${base}/api/inbox`, {
                    headers: { cookie: 'maintain_session=wrong' },
                })
            ).status,
        ).toBe(401)
        const json = await fetch(`${base}/login`, {
            method: 'POST',
            redirect: 'manual',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ token: 's3cret' }),
        })
        expect(json.status).toBe(303)
    } finally {
        server.stop(true)
    }
})

test('with no token on loopback nothing is gated', async () => {
    const { server, base } = setup(null)
    try {
        expect((await fetch(`${base}/api/inbox`)).status).toBe(200)
    } finally {
        server.stop(true)
    }
})

test('the session cookie is an opaque id with strict flags, Secure behind https', async () => {
    const { server, base } = setup('s3cret')
    try {
        const plain = await fetch(`${base}/login`, form('s3cret'))
        const set = plain.headers.get('set-cookie') ?? ''
        expect(set).not.toContain('s3cret')
        expect(set).toMatch(/^maintain_session=[0-9a-f]{64};/)
        expect(set).toContain('HttpOnly')
        expect(set).toContain('SameSite=Strict')
        expect(set).toContain('Path=/')
        expect(set).not.toContain('Secure')
        const proxied = await fetch(base + '/login', {
            ...form('s3cret'),
            headers: {
                ...form('s3cret').headers,
                'x-forwarded-proto': 'https',
            },
        })
        expect(proxied.headers.get('set-cookie')).toContain('; Secure')
    } finally {
        server.stop(true)
    }
})

test('GET /login serves a form and ignores ?token=', async () => {
    const { server, base } = setup('s3cret')
    try {
        const page = await fetch(`${base}/login?token=s3cret`, {
            redirect: 'manual',
        })
        expect(page.status).toBe(200)
        expect(page.headers.get('set-cookie')).toBeNull()
        const text = await page.text()
        expect(text).toContain('method="post"')
        expect(text).not.toContain('<script')
        expect((await fetch(`${base}/api/inbox`)).status).toBe(401)
    } finally {
        server.stop(true)
    }
})

test('a wrong token is 401 and a foreign Origin is 403', async () => {
    const { server, base } = setup('s3cret')
    try {
        const wrong = await fetch(`${base}/login`, form('nope'))
        expect(wrong.status).toBe(401)
        expect(wrong.headers.get('set-cookie')).toBeNull()
        const foreign = await fetch(`${base}/login`, {
            ...form('s3cret'),
            headers: {
                ...form('s3cret').headers,
                origin: 'https://evil.example',
            },
        })
        expect(foreign.status).toBe(403)
    } finally {
        server.stop(true)
    }
})

test('login is limited to 5 attempts a minute, even with the right token', async () => {
    const { server, base, ctx } = setup('s3cret')
    try {
        for (let i = 0; i < 5; i++)
            expect((await fetch(`${base}/login`, form('nope'))).status).toBe(
                401,
            )
        const blocked = await fetch(`${base}/login`, form('s3cret'))
        expect(blocked.status).toBe(429)
        expect(Number(blocked.headers.get('retry-after'))).toBeGreaterThan(0)
        ctx.setNow(new Date(NOW.getTime() + 61_000))
        expect((await fetch(`${base}/login`, form('s3cret'))).status).toBe(303)
    } finally {
        server.stop(true)
    }
})

test('every response carries the security headers', async () => {
    const { server, base } = setup('s3cret')
    try {
        const cookie = await sessionCookie(base, 's3cret')
        const responses = [
            await fetch(`${base}/api/inbox`, { headers: { cookie } }),
            await fetch(`${base}/api/nope`, { headers: { cookie } }),
            await fetch(`${base}/`, { headers: { cookie } }),
            await fetch(`${base}/login`),
            await fetch(`${base}/login`, form('nope')),
            await fetch(`${base}/api/inbox`),
            await fetch(`${base}/`),
            await fetch(`${base}/`, { method: 'PUT', headers: { cookie } }),
        ]
        expect(responses.map((r) => r.status)).toEqual([
            200, 404, 404, 200, 401, 401, 401, 405,
        ])
        for (const response of responses) {
            expect(response.headers.get('x-content-type-options')).toBe(
                'nosniff',
            )
            expect(response.headers.get('referrer-policy')).toBe('no-referrer')
            const csp = response.headers.get('content-security-policy') ?? ''
            expect(csp).toContain("default-src 'none'")
            expect(csp).toContain("script-src 'self'")
            expect(csp).toContain("frame-ancestors 'none'")
        }
    } finally {
        server.stop(true)
    }
})

test('a browser form post with Origin null is accepted only when Sec-Fetch-Site says same-origin', async () => {
    const { server, base } = setup('s3cret')
    try {
        const post = (site: string) =>
            fetch(`${base}/login`, {
                ...form('s3cret'),
                headers: {
                    ...form('s3cret').headers,
                    origin: 'null',
                    'sec-fetch-site': site,
                },
            })
        expect((await post('same-origin')).status).toBe(303)
        expect((await post('cross-site')).status).toBe(403)
    } finally {
        server.stop(true)
    }
})

test('a one-time login link opens a session once, and a bearer token works for scripts', async () => {
    let link = ''
    const { server, base } = setup('s3cret', '127.0.0.1', true, (path) => {
        link = path
    })
    try {
        expect(link).toMatch(/^\/login\/[0-9a-f]{48}$/)
        expect((await fetch(`${base}/api/inbox`)).status).toBe(401)
        const opened = await fetch(base + link, { redirect: 'manual' })
        expect(opened.status).toBe(303)
        const cookie = opened.headers.get('set-cookie') ?? ''
        expect(cookie).toContain('HttpOnly')
        expect(cookie).not.toContain('s3cret')
        const session = cookie.split(';')[0] as string
        expect(
            (await fetch(`${base}/api/inbox`, { headers: { cookie: session } }))
                .status,
        ).toBe(200)
        const again = await fetch(base + link, { redirect: 'manual' })
        expect(again.status).toBe(401)
        expect(again.headers.get('set-cookie')).toBeNull()
        const bearer = (token: string) =>
            fetch(`${base}/api/inbox`, {
                headers: { authorization: `Bearer ${token}` },
            })
        expect((await bearer('s3cret')).status).toBe(200)
        expect((await bearer('wrong')).status).toBe(401)
    } finally {
        server.stop(true)
    }
})
