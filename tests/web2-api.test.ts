import { expect, test } from 'bun:test'
import { startServer } from '../src/api/server.ts'
import type {
    ActionResponse,
    AppResponse,
    DiffResponse,
    InboxResponse,
} from '../src/api/types.ts'
import { realCtx } from '../src/core/ctx.ts'
import { openDb } from '../src/core/db.ts'
import { holdDaemon, makeHome, makeRepo } from './kit.ts'
import { seedDb, type SeedSpec } from './seed.ts'

const fixture = (name: string, scope: string) => ({
    name,
    installed: '1.0.0',
    severity: 'high',
    rule: 'cvss',
    scope,
    direct: true,
    path: [name],
    fixedIn: '1.0.1',
    advisories: [],
})

function vuln(production: number, development: number) {
    return {
        packages: [
            ...Array.from({ length: production }, (_, i) =>
                fixture(`prod-${i}`, 'production'),
            ),
            ...Array.from({ length: development }, (_, i) =>
                fixture(`dev-${i}`, 'development'),
            ),
        ],
    }
}

function setup(spec: SeedSpec, daemon = false) {
    const home = makeHome()
    if (daemon) holdDaemon(home.env.MAINTAIN_HOME as string)
    const db = openDb(':memory:')
    const ids = seedDb(db, spec)
    const server = startServer({
        env: {
            db,
            ctx: realCtx({ quiet: true }),
            configDir: home.path,
            version: '1',
            home: home.env.MAINTAIN_HOME as string,
        },
        port: 0,
        host: '127.0.0.1',
        uiDir: null,
        token: null,
    })
    const base = `http://127.0.0.1:${server.port}`
    const post = (path: string, body?: unknown) =>
        fetch(base + path, {
            method: 'POST',
            headers: { 'x-maintain': '1', origin: base },
            body: body === undefined ? undefined : JSON.stringify(body),
        })
    const get = async <T>(path: string) =>
        (await (await fetch(base + path)).json()) as T
    return { db, ids, server, post, get, home }
}

test('serious findings group per app and cause, production first, and automatic ones stay out', async () => {
    const { ids, server, get } = setup({
        apps: [
            { id: 'shop', tier: 'prod', mode: 'report' },
            { id: 'blog', tier: 'side', mode: 'report' },
            { id: 'auto', tier: 'prod', mode: 'auto' },
        ],
        findings: [
            {
                app: 'shop',
                watcher: 'security',
                detector: 'security/vuln',
                kind: 'vuln',
                subject: 'bun.lock',
                severity: 'high',
                fix: 'deterministic',
                title: '14 vulnerable packages',
                evidence: vuln(3, 11),
            },
            {
                app: 'shop',
                watcher: 'security',
                detector: 'security/vuln',
                kind: 'vuln-major',
                subject: 'bun.lock',
                severity: 'critical',
                fix: 'agent',
                title: 'majors',
                evidence: vuln(1, 0),
            },
            {
                app: 'blog',
                watcher: 'security',
                kind: 'secret',
                severity: 'critical',
                fix: 'manual',
                title: 'A key is tracked',
            },
            {
                app: 'auto',
                watcher: 'security',
                kind: 'vuln',
                severity: 'critical',
                fix: 'deterministic',
                title: 'handled alone',
                evidence: vuln(1, 0),
            },
            {
                app: 'shop',
                watcher: 'hygiene',
                severity: 'medium',
                fix: 'manual',
                title: 'medium and quiet',
            },
        ],
    })
    try {
        const inbox = await get<InboxResponse>('/api/inbox')
        expect(inbox.attention.map((row) => row.title)).toEqual([
            '14 vulnerable packages, 3 used in production',
        ])
        expect(inbox.attention[0]).toMatchObject({
            appId: 'shop',
            severity: 'critical',
            production: 3,
            fixable: true,
        })
        expect(inbox.attention[0]?.findingIds.toSorted()).toEqual(
            [ids[1] as string, ids[0] as string].toSorted(),
        )
        expect(inbox.needsYou.map((item) => item.title).toSorted()).toEqual([
            'A key is tracked',
            'medium and quiet',
        ])
        expect(inbox.count).toBe(3)
        expect(inbox.rest).toEqual({ findings: 1, apps: 1 })
    } finally {
        server.stop(true)
    }
})

test('without a daemon an action runs at once, with one it queues and says when', async () => {
    const repo = makeRepo({ files: { 'a.txt': 'one\n' } })
    const alone = setup({
        apps: [{ id: 'shop', path: repo.path }],
        findings: [{ app: 'shop', state: 'proposed', title: 'p' }],
    })
    try {
        const reply = (await (
            await alone.post(`/api/findings/${alone.ids[0]}/reject`, {
                reason: 'too big',
            })
        ).json()) as ActionResponse
        expect(reply.outcome).toMatchObject({ ran: true, status: 'done' })
        expect(reply.finding.intent).toBeNull()
        expect(reply.finding.state).toBe('open')
    } finally {
        alone.server.stop(true)
        repo.cleanup()
    }
    const queued = setup(
        {
            apps: [{ id: 'shop' }],
            findings: [{ app: 'shop', state: 'proposed', title: 'p' }],
        },
        true,
    )
    try {
        const reply = (await (
            await queued.post(`/api/findings/${queued.ids[0]}/approve`)
        ).json()) as ActionResponse
        expect(reply.outcome.ran).toBe(false)
        expect(reply.outcome.status).toBe('queued')
        expect(reply.outcome.nextPassSeconds).toBeGreaterThanOrEqual(0)
        expect(reply.finding.intent).toBe('approve')
        const inbox = await queued.get<InboxResponse>('/api/inbox')
        expect(inbox.daemon.running).toBe(true)
    } finally {
        queued.server.stop(true)
    }
})

test('an approval that cannot run clears its intent and says why', async () => {
    const { ids, server, post, get } = setup({
        apps: [{ id: 'shop' }],
        findings: [
            {
                app: 'shop',
                state: 'proposed',
                title: 'p',
                attempts: [{ how: 'recipe', outcome: 'proposed' }],
            },
        ],
    })
    try {
        const reply = (await (
            await post(`/api/findings/${ids[0]}/approve`)
        ).json()) as ActionResponse
        expect(reply.outcome.status).toBe('skipped')
        expect(reply.outcome.reason).toBeTruthy()
        expect(reply.finding.intent).toBeNull()
        const events = await get<{ events: { action: string }[] }>(
            `/api/events?finding=${ids[0]}`,
        )
        expect(events.events.map((e) => e.action)).toContain('intent_failed')
    } finally {
        server.stop(true)
    }
})

test('the diff is the real patch between the attempt commits', async () => {
    const repo = makeRepo({ files: { 'a.txt': 'one\ntwo\n' } })
    const base = repo.git('rev-parse', 'HEAD')
    const head = repo.commit('change', { 'a.txt': 'one\n2\nthree\n' })
    const { ids, server, get } = setup({
        apps: [{ id: 'shop', path: repo.path }],
        findings: [
            {
                app: 'shop',
                state: 'proposed',
                title: 'p',
                attempts: [
                    {
                        how: 'recipe',
                        outcome: 'proposed',
                        baseSha: base,
                        headSha: head,
                    },
                ],
            },
            {
                app: 'shop',
                subject: 'none',
                state: 'proposed',
                title: 'no commits',
                attempts: [{ how: 'recipe', outcome: 'proposed' }],
            },
        ],
    })
    try {
        const diff = await get<DiffResponse>(`/api/findings/${ids[0]}/diff`)
        expect(diff.available).toBe(true)
        expect(diff.files).toHaveLength(1)
        expect(diff.files[0]).toMatchObject({
            path: 'a.txt',
            added: 2,
            removed: 1,
        })
        expect(diff.files[0]?.patch).toContain('-two')
        expect(diff.files[0]?.patch).toContain('+three')
        const none = await get<DiffResponse>(`/api/findings/${ids[1]}/diff`)
        expect(none.available).toBe(false)
        expect(none.reason).toBeTruthy()
    } finally {
        server.stop(true)
        repo.cleanup()
    }
})

test('the app page forecasts the mode, hides watchers that cannot run and takes a tier', async () => {
    const { server, get, post } = setup({
        apps: [{ id: 'shop', tier: 'prod', mode: 'propose' }],
        findings: [
            { app: 'shop', fix: 'deterministic', title: 'a' },
            { app: 'shop', fix: 'deterministic', title: 'b' },
            { app: 'shop', fix: 'manual', title: 'c' },
        ],
    })
    try {
        const app = (await get<AppResponse>('/api/apps/shop')).app
        expect(app.forecast).toMatchObject({
            mode: 'propose',
            mergeAlone: 0,
            waitForYou: 2,
        })
        expect(app.watchers.map((w) => w.watcher)).not.toContain('prod')
        const changed = (await (
            await post('/api/apps/shop/tier', { tier: 'archived' })
        ).json()) as AppResponse
        expect(changed.app.tier).toBe('archived')
        expect(
            (await post('/api/apps/shop/tier', { tier: 'nope' })).status,
        ).toBe(400)
    } finally {
        server.stop(true)
    }
})
