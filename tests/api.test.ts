import { afterEach, beforeEach, expect, test } from 'bun:test'
import { startServer } from '../src/api/server.ts'
import type {
    FindingDetail,
    FindingsResponse,
    HealthResponse,
    StatusResponse,
} from '../src/api/types.ts'
import { fakeCtx } from '../src/core/ctx.ts'
import { openDb } from '../src/core/db.ts'
import { holdDaemon, makeHome } from './kit.ts'
import { seedDb } from './seed.ts'

let server: ReturnType<typeof startServer>
let base: string
let ids: string[]
const db = openDb(':memory:')

beforeEach(() => {
    const home = makeHome().path
    holdDaemon(home)
    ids = seedDb(db, {
        apps: [{ id: 'one', stacks: ['bun'] }],
        findings: [
            { app: 'one', severity: 'high', title: 'High one' },
            {
                app: 'one',
                state: 'proposed',
                attempts: [
                    {
                        how: 'recipe',
                        outcome: 'proposed',
                        proofs: [
                            {
                                name: 'tests',
                                ok: true,
                                detail: '12 passed',
                                durationMs: 900,
                            },
                        ],
                        diff: {
                            files: [{ path: 'a.ts', added: 1, removed: 0 }],
                            total: { added: 1, removed: 0 },
                        },
                    },
                ],
            },
        ],
    })
    server = startServer({
        env: {
            db,
            ctx: fakeCtx(),
            configDir: '/nonexistent',
            version: '9.9.9',
            home,
        },
        port: 0,
        host: '127.0.0.1',
        uiDir: null,
    })
    base = `http://127.0.0.1:${server.port}`
})

afterEach(async () => {
    await server.stop(true)
    db.exec(
        'DELETE FROM attempts; DELETE FROM findings; DELETE FROM apps; DELETE FROM meta',
    )
})

const post = (
    path: string,
    headers: Record<string, string> = { 'x-maintain': '1', origin: base },
) => fetch(base + path, { method: 'POST', headers })

test('GET routes return the documented shapes', async () => {
    const status = (await (
        await fetch(`${base}/api/status`)
    ).json()) as StatusResponse
    expect(status).toMatchObject({
        version: '9.9.9',
        paused: false,
        openFindings: { high: 1, medium: 1 },
    })
    expect(status.apps[0]).toMatchObject({
        id: 'one',
        stacks: ['bun'],
        lastScan: null,
    })

    const apps = (await (await fetch(`${base}/api/apps`)).json()) as {
        apps: unknown[]
    }
    expect(apps.apps).toHaveLength(1)
    const app = (await (await fetch(`${base}/api/apps/one`)).json()) as {
        app: { policy: { mode: string } }
    }
    expect(app.app.policy.mode).toBe('propose')
    expect((app.app as unknown as { mode: unknown }).mode).toBeNull()

    const all = (await (
        await fetch(`${base}/api/findings?app=one&severity=high`)
    ).json()) as FindingsResponse
    expect(all.findings.map((f) => f.title)).toEqual(['High one'])
    const proposed = (await (
        await fetch(`${base}/api/findings?state=proposed`)
    ).json()) as FindingsResponse
    expect(proposed.findings).toHaveLength(1)

    const detail = (await (
        await fetch(`${base}/api/findings/${ids[1]}`)
    ).json()) as { finding: FindingDetail }
    expect(detail.finding.attemptLog[0]?.proofs[0]).toMatchObject({
        name: 'tests',
        ok: true,
    })
    expect(detail.finding.events.map((e) => e.action)).toEqual(['detected'])

    const events = (await (
        await fetch(`${base}/api/events?app=one`)
    ).json()) as { events: unknown[] }
    expect(events.events).toHaveLength(2)
    expect((await fetch(`${base}/api/nope`)).status).toBe(404)
    expect((await fetch(`${base}/api/apps/missing`)).status).toBe(404)
})

test('POST routes refuse a request without the header or from another origin', async () => {
    const path = `/api/findings/${ids[0]}/dismiss`
    expect((await post(path, {})).status).toBe(403)
    expect((await post(path, { 'x-maintain': '1' })).status).toBe(403)
    expect(
        (
            await post(path, {
                'x-maintain': '1',
                origin: 'https://evil.example',
            })
        ).status,
    ).toBe(403)
    expect((await post(path, { origin: base })).status).toBe(403)
    expect(
        db
            .query('SELECT state FROM findings WHERE id = ?')
            .get(ids[0] as string),
    ).toEqual({ state: 'open' })
})

test('dismiss, reopen, intents, pause and resume work through POST', async () => {
    const [open, proposed] = ids as [string, string]
    expect((await post(`/api/findings/${open}/dismiss`)).status).toBe(200)
    expect(
        (
            (await (
                await fetch(`${base}/api/findings`)
            ).json()) as FindingsResponse
        ).findings.map((f) => f.id),
    ).toEqual([proposed])
    const reopened = (await (
        await post(`/api/findings/${open}/reopen`)
    ).json()) as { finding: FindingDetail }
    expect(reopened.finding.state).toBe('open')

    const approved = (await (
        await post(`/api/findings/${proposed}/approve`)
    ).json()) as { finding: FindingDetail }
    expect(approved.finding.intent).toBe('approve')
    expect((await post(`/api/findings/${open}/approve`)).status).toBe(409)
    expect((await post(`/api/findings/${open}/fix`)).status).toBe(200)
    expect((await post(`/api/findings/${proposed}/reject`)).status).toBe(200)

    expect((await post('/api/apps/one/pause')).status).toBe(200)
    expect(db.query("SELECT paused FROM apps WHERE id = 'one'").get()).toEqual({
        paused: 1,
    })
    expect((await post('/api/apps/one/resume')).status).toBe(200)
    expect(await (await post('/api/pause')).json()).toEqual({ paused: true })
    expect(
        ((await (await fetch(`${base}/api/status`)).json()) as StatusResponse)
            .paused,
    ).toBe(true)
    expect(await (await post('/api/resume')).json()).toEqual({ paused: false })
})

test('a request whose Host is not loopback is refused, and a bad limit is a 400', async () => {
    const rebound = await fetch(`${base}/api/status`, {
        headers: { host: 'evil.example' },
    })
    expect(rebound.status).toBe(403)
    expect((await fetch(`${base}/api/events?limit=abc`)).status).toBe(400)
})

test('GET /api/health returns the doctor rows', async () => {
    const health = (await (
        await fetch(`${base}/api/health`)
    ).json()) as HealthResponse
    expect(health.checks.map((c) => c.id)).toEqual(
        expect.arrayContaining(['git', 'database', 'tick', 'lock', 'disk']),
    )
    expect(typeof health.ok).toBe('boolean')
})
