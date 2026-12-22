import { afterAll, beforeAll, beforeEach, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Ctx, TlsPeer } from '../src/core/ctx.ts'
import { type Db, openDb } from '../src/core/db.ts'
import type { App } from '../src/core/registry.ts'
import { scan } from '../src/core/scan.ts'
import { DAY_MS } from '../src/core/settings.ts'
import { queueImmediate } from '../src/notify/immediate.ts'
import { pending } from '../src/notify/outbox.ts'
import { prodPhase } from '../src/daemon/prod-phase.ts'
import { PROD_DETECTORS } from '../src/detectors/prod/index.ts'
import { checkAssets } from '../src/detectors/prod/assets.ts'
import { inputFor } from '../src/detectors/prod/common.ts'
import { productionHealthySince } from '../src/detectors/prod/health.ts'
import { repoSide } from '../src/detectors/prod/repo-version.ts'
import { type FakeCtx, fakeCtx, makeRepo } from './kit.ts'
import { seedDb } from './seed.ts'
import { buildDigest } from '../src/notify/digest.ts'

type Route = { status?: number; type?: string; body?: string | Uint8Array }
let routes: Record<string, Route>
let hits: string[]
let server: Bun.Server<undefined>
let origin: string
let dir: string
let db: Db

beforeAll(() => {
    server = Bun.serve({
        port: 0,
        fetch(request) {
            const path = new URL(request.url).pathname
            hits.push(`${request.method} ${path}`)
            const route = routes[path] ?? routes['*']
            if (!route) return new Response('missing', { status: 404 })
            return new Response((route.body ?? '') as BodyInit, {
                status: route.status ?? 200,
                headers: { 'content-type': route.type ?? 'text/html' },
            })
        },
    })
    origin = `http://localhost:${server.port}`
    dir = mkdtempSync(join(tmpdir(), 'maintain-prod-'))
})
afterAll(async () => {
    await server.stop(true)
    rmSync(dir, { recursive: true, force: true })
})

const START = '2026-03-02T00:00:00.000Z'
const CONFIG_DIR = '/cfg'
const CONFIG_FILE = `${CONFIG_DIR}/config.toml`

function peer(days: number, over: Partial<TlsPeer> = {}): TlsPeer {
    return {
        validTo: new Date(
            Date.parse(START) + days * DAY_MS + 3_600_000,
        ).toISOString(),
        hostnameOk: true,
        authorized: true,
        authError: null,
        ...over,
    }
}

function app(over: Partial<App> = {}): App {
    return {
        id: 'shop',
        name: 'shop',
        path: '/work/shop',
        remote: null,
        defaultBranch: 'main',
        stacks: [],
        tier: 'prod',
        policy: {},
        paused: false,
        addedAt: START,
        ...over,
    }
}

function setup(
    toml: string,
    extra: {
        tls?: Record<string, TlsPeer | Error>
        files?: Record<string, string>
        exec?: Ctx['exec']
    } = {},
): FakeCtx {
    const base = fakeCtx({
        now: START,
        configDir: CONFIG_DIR,
        files: { [CONFIG_FILE]: toml, ...extra.files },
        tls: extra.tls,
    })
    const real = {
        ...base,
        fetch: (input: string | URL | Request, init?: RequestInit) =>
            fetch(input, init),
    } as FakeCtx
    if (extra.exec) real.exec = extra.exec
    return real
}

const WATCH = (extra = '') =>
    `[prod]\nnetworkProbe = "${origin}/network-probe"\n\n[prod.shop]\nurls = ["${origin}"]\n${extra}`

async function detect(ctx: FakeCtx, id: string, a = app()) {
    const detector = PROD_DETECTORS.find((d) => d.id === id)!
    return detector.run(a, ctx)
}

beforeEach(() => {
    hits = []
    routes = {
        '*': { body: '<html><title>Shop</title><body>welcome</body></html>' },
    }
})

const TICK = 10 * 60_000

function scheduled(ctx: FakeCtx): FakeCtx {
    ctx.scheduled = true
    return ctx
}

test('three detector runs in one second are not an outage, and a manual scan never counts', async () => {
    routes = { '*': { status: 503, body: 'down' } }
    const ctx = setup(WATCH())
    for (let i = 0; i < 6; i++)
        expect(await detect(ctx, 'prod/down')).toEqual([])
    scheduled(ctx)
    for (let i = 0; i < 3; i++) {
        expect(await detect(ctx, 'prod/down')).toEqual([])
        ctx.advance(1000)
    }
})

test('down needs strikes spread over fifteen minutes, then says since when', async () => {
    routes = { '*': { status: 503, body: 'down' } }
    const ctx = scheduled(setup(WATCH()))
    const outcomes: number[] = []
    for (let i = 0; i < 3; i++) {
        outcomes.push((await detect(ctx, 'prod/down')).length)
        ctx.advance(TICK)
    }
    expect(outcomes).toEqual([0, 0, 1])
    ctx.advance(-TICK)
    const [found] = await detect(ctx, 'prod/down')
    expect(found?.severity).toBe('critical')
    expect(found?.title).toContain('503')
    expect(found?.detail).toContain('since 00:00 UTC on 2026-03-02')
    routes = { '*': { body: 'ok' } }
    ctx.advance(TICK)
    expect(await detect(ctx, 'prod/down')).toEqual([])
    routes = { '*': { status: 503 } }
    ctx.advance(TICK)
    expect(await detect(ctx, 'prod/down')).toEqual([])
})

test('a one-minute cadence needs the full fifteen minutes before it alerts', async () => {
    routes = { '*': { status: 503, body: 'down' } }
    const ctx = scheduled(setup(WATCH()))
    let alerts = 0
    for (let i = 0; i < 14; i++) {
        alerts += (await detect(ctx, 'prod/down')).length
        ctx.advance(60_000)
    }
    expect(alerts).toBe(0)
    ctx.advance(60_000)
    expect((await detect(ctx, 'prod/down')).length).toBe(1)
})

test('a sleep of more than 45 minutes resets the strikes', async () => {
    routes = { '*': { status: 503, body: 'down' } }
    const ctx = scheduled(setup(WATCH()))
    await detect(ctx, 'prod/down')
    ctx.advance(TICK)
    await detect(ctx, 'prod/down')
    ctx.advance(8 * 3_600_000)
    expect(await detect(ctx, 'prod/down')).toEqual([])
    ctx.advance(TICK)
    expect(await detect(ctx, 'prod/down')).toEqual([])
    ctx.advance(TICK)
    const [found] = await detect(ctx, 'prod/down')
    expect(found?.detail).toContain('since 08:10 UTC')
})

test('no network here: nothing is counted and an open alert stays', async () => {
    routes = { '*': { status: 503, body: 'down' } }
    const ctx = scheduled(setup(WATCH()))
    for (let i = 0; i < 3; i++) {
        await detect(ctx, 'prod/down')
        ctx.advance(TICK)
    }
    ctx.advance(-TICK)
    expect((await detect(ctx, 'prod/down')).length).toBe(1)
    const offline = scheduled(
        setup(
            `[prod]\nnetworkProbe = "http://localhost:1/x"\n\n[prod.shop]\nurls = ["${origin}"]\n`,
        ),
    )
    for (let i = 0; i < 5; i++) {
        expect(await detect(offline, 'prod/down')).toEqual([])
        offline.advance(TICK)
    }
    expect(
        offline.calls.some(
            (c) => c.kind === 'log' && c.message.includes('no network here'),
        ),
    ).toBe(true)
})

test('down is high on a side app and skipped when the app has no table', async () => {
    routes = { '*': { status: 500 } }
    const ctx = setup(WATCH())
    scheduled(ctx)
    const side = app({ tier: 'side' })
    for (let i = 0; i < 2; i++) {
        await detect(ctx, 'prod/down', side)
        ctx.advance(TICK)
    }
    expect((await detect(ctx, 'prod/down', side))[0]?.severity).toBe('high')
    const bare = setup('')
    expect(await PROD_DETECTORS[0]!.active!(app(), bare)).toBe(false)
})

test('an image served as html and a missing script fail the assets check', async () => {
    routes = {
        '/': {
            body: '<html><head><link rel="stylesheet" href="/s.css"><script src="/a.js"></script></head><body><img src="/logo.png"><img src="https://cdn.example.com/x.png"></body></html>',
        },
        '/s.css': { type: 'text/css', body: 'a{}' },
        '/a.js': { type: 'application/javascript', body: '1' },
        '/logo.png': { type: 'text/html', body: '<html>spa fallback</html>' },
    }
    const ctx = setup(WATCH())
    const [found] = await detect(ctx, 'prod/assets')
    expect(found?.severity).toBe('medium')
    expect(found?.detail).toContain('/logo.png')
    expect(found?.detail).toContain('text/html')
    expect(hits.some((h) => h.includes('cdn'))).toBe(false)
    routes['/a.js'] = { status: 404 }
    ctx.advance(DAY_MS + 1)
    const [again] = await detect(ctx, 'prod/assets')
    expect(again?.severity).toBe('high')
})

test('assets stops at 60 files', async () => {
    const tags = Array.from(
        { length: 80 },
        (_, i) => `<img src="/i${i}.png">`,
    ).join('')
    routes = {
        '/': { body: `<html>${tags}</html>` },
        '*': { type: 'image/png', body: 'x' },
    }
    const ctx = setup(WATCH())
    const input = (await inputFor(app(), ctx))!
    await checkAssets(input)
    expect(hits.filter((h) => h.startsWith('HEAD')).length).toBe(60)
})

test('a 200 error page and missing expected text are findings', async () => {
    routes = {
        '*': { body: '<html><title>Internal Server Error</title></html>' },
    }
    const ctx = setup(WATCH('expect = "Welcome to Shop"\n'))
    const found = await detect(ctx, 'prod/content')
    expect(found.map((f) => f.kind).toSorted()).toEqual([
        'error-page',
        'text-missing',
    ])
    routes = {
        '*': {
            body: `<html><title>Shop</title>${'x'.repeat(9000)} Welcome to Shop and an Internal Server Error in a blog post</html>`,
        },
    }
    ctx.advance(60_000)
    expect(await detect(ctx, 'prod/content')).toEqual([])
})

test('certificate at 22, 20 and 6 days', async () => {
    const host = 'shop.example.com'
    const toml = `[prod.shop]\nurls = ["https://${host}"]\n`
    const severities: (string | undefined)[] = []
    for (const days of [22, 20, 6]) {
        const ctx = setup(toml, { tls: { [host]: peer(days) } })
        severities.push((await detect(ctx, 'prod/tls'))[0]?.severity)
    }
    expect(severities).toEqual([undefined, 'medium', 'high'])
    const wrong = setup(toml, {
        tls: { [host]: peer(90, { hostnameOk: false }) },
    })
    expect((await detect(wrong, 'prod/tls'))[0]?.kind).toBe('hostname')
})

test('tls is not probed on plain localhost', async () => {
    const ctx = setup(WATCH())
    expect(await detect(ctx, 'prod/tls')).toEqual([])
    expect(ctx.calls.some((c) => c.kind === 'tls')).toBe(false)
})

test('domain expiry from RDAP, cached a day, unknown registries skipped', async () => {
    const toml = `[prod.shop]\nurls = ["https://shop.example.fr"]\n`
    const rdap = 'https://rdap.org/domain/example.fr'
    const soon = new Date(Date.parse(START) + 10 * DAY_MS).toISOString()
    let calls = 0
    const ctx = setup(toml)
    ctx.fetch = async (input) => {
        calls++
        if (String(input) !== rdap) throw new Error('unexpected')
        return Response.json({
            events: [{ eventAction: 'expiration', eventDate: soon }],
        })
    }
    expect((await detect(ctx, 'prod/domain'))[0]?.severity).toBe('medium')
    await detect(ctx, 'prod/domain')
    expect(calls).toBe(1)
    const unknown = setup(toml)
    unknown.fetch = async () => new Response('nope', { status: 404 })
    expect(await detect(unknown, 'prod/domain')).toEqual([])
})

test('headers: no hsts and a leaked server version are low', async () => {
    const toml = `[prod.shop]\nurls = ["https://shop.example.com"]\n`
    const ctx = setup(toml)
    ctx.fetch = async () =>
        new Response('<html></html>', {
            headers: { server: 'nginx/1.18.0', 'content-type': 'text/html' },
        })
    const found = await detect(ctx, 'prod/headers')
    expect(found.map((f) => f.kind).toSorted()).toEqual([
        'no-hsts',
        'server-version',
    ])
    expect(found.every((f) => f.severity === 'low')).toBe(true)
})

test('exposed: a catch-all page is no leak, a real .env is', async () => {
    routes = {
        '*': { body: '<!doctype html><html><body>KEY=value</body></html>' },
    }
    const ctx = setup(WATCH())
    expect(await detect(ctx, 'prod/exposed')).toEqual([])
    routes = {
        '/.env': {
            type: 'text/plain',
            body: 'DB_URL=postgres://x\nSECRET=abc\n',
        },
        '*': { body: '<html></html>' },
    }
    ctx.advance(DAY_MS + 1)
    const [found] = await detect(ctx, 'prod/exposed')
    expect(found?.kind).toBe('env-file')
    expect(found?.severity).toBe('high')
    expect(JSON.stringify(found)).not.toContain('postgres://x')
})

test('exposed: a source map holding a secret is found, without the secret', async () => {
    routes = {
        '/': { body: '<html><script src="/app.js"></script></html>' },
        '/app.js.map': {
            type: 'application/json',
            body: JSON.stringify({
                version: 3,
                sources: ['a.ts'],
                mappings: 'AAAA',
                sourcesContent: [
                    `const k = "${['sk', 'live'].join('_')}_abcdefghijklmnop1234"`,
                ],
            }),
        },
        '*': { body: '<html></html>' },
    }
    const ctx = setup(WATCH())
    const [found] = await detect(ctx, 'prod/exposed')
    expect(found?.kind).toBe('source-map-secret')
    expect(JSON.stringify(found)).not.toContain('abcdefghijklmnop')
})

test('slow checks run at most once per 24 hours', async () => {
    const ctx = setup(WATCH())
    await detect(ctx, 'prod/headers')
    const first = hits.length
    ctx.advance(23 * 3_600_000)
    await detect(ctx, 'prod/headers')
    expect(hits.length).toBe(first)
    ctx.advance(2 * 3_600_000)
    await detect(ctx, 'prod/headers')
    expect(hits.length).toBe(first + 1)
})

test('requests are GET or HEAD with the maintain user agent and never leave the domain', async () => {
    let agent: string | null = null
    const other = Bun.serve({ port: 0, fetch: () => new Response('elsewhere') })
    routes = { '/': { status: 302, body: '' } }
    const redirect = Bun.serve({
        port: 0,
        fetch(request) {
            agent = request.headers.get('user-agent')
            return Response.redirect(`http://127.0.0.1:${other.port}/`, 302)
        },
    })
    const toml = `[prod]\nnetworkProbe = "${origin}/p"\n\n[prod.shop]\nurls = ["http://localhost:${redirect.port}"]\n`
    const ctx = scheduled(setup(toml))
    let found: Awaited<ReturnType<typeof detect>> = []
    for (let i = 0; i < 3; i++) {
        found = await detect(ctx, 'prod/down')
        ctx.advance(TICK)
    }
    expect(agent).toMatch(/^maintain\//)
    expect(found[0]?.title).toContain('redirects')
    await redirect.stop(true)
    await other.stop(true)
    expect(
        ctx.calls
            .filter((c) => c.kind === 'fetch')
            .every((c) =>
                ['GET', 'HEAD', undefined].includes((c as any).init?.method),
            ),
    ).toBe(true)
})

async function versionRig(deployed: { v: string }, green: boolean | null) {
    const repo = makeRepo({
        remote: true,
        files: {
            'package.json': JSON.stringify({ name: 'shop', version: '0.6.9' }),
        },
    })
    repo.commit('chore: bump', {
        'package.json': JSON.stringify({ name: 'shop', version: '0.7.0' }),
    })
    repo.git('push', '-q', 'origin', 'main')
    const sha = repo.git('rev-parse', 'HEAD')
    const a = app({ path: repo.path, remote: 'me/shop' })
    const exec: Ctx['exec'] = async (cmd, args, opts) => {
        if (cmd === 'gh') {
            if (green === null)
                return { code: 1, stdout: '', stderr: 'x', timedOut: false }
            return {
                code: 0,
                stdout: JSON.stringify([
                    {
                        status: 'completed',
                        conclusion: green ? 'success' : 'failure',
                    },
                ]),
                stderr: '',
                timedOut: false,
            }
        }
        if (cmd === 'git' && args[0] === 'remote')
            return {
                code: 0,
                stdout: 'git@github.com:me/shop.git',
                stderr: '',
                timedOut: false,
            }
        const proc = Bun.spawnSync([cmd, ...args], { cwd: opts?.cwd })
        return {
            code: proc.exitCode,
            stdout: proc.stdout.toString(),
            stderr: proc.stderr.toString(),
            timedOut: false,
        }
    }
    routes = {
        '/version.json': {
            type: 'application/json',
            get body() {
                return JSON.stringify({ version: deployed.v })
            },
        } as Route,
        '*': { body: '<html></html>' },
    }
    return { repo, sha, a, exec }
}

const VERSIONED = (extra = '') =>
    WATCH(
        `version = { path = "/version.json", key = "version", compare = "package" }\n${extra}`,
    )

test('version lag under and over the threshold, and with a red CI', async () => {
    const deployed = { v: '0.6.9' }
    const { repo, a, exec } = await versionRig(deployed, true)
    const ctx = setup(VERSIONED(), { exec })
    ctx.setNow(new Date(Date.now() + 3_600_000 * 5))
    expect(await detect(ctx, 'prod/version', a)).toEqual([])
    ctx.setNow(new Date(Date.now() + 3 * DAY_MS))
    const [found] = await detect(ctx, 'prod/version', a)
    expect(found?.title).toBe(
        'Production runs 0.6.9, main has had 0.7.0 for 3 days',
    )
    const red = await versionRig(deployed, false)
    const redCtx = setup(VERSIONED(), { exec: red.exec })
    redCtx.setNow(new Date(Date.now() + 3 * DAY_MS))
    expect(await detect(redCtx, 'prod/version', red.a)).toEqual([])
    const caught = setup(VERSIONED(), { exec })
    caught.setNow(new Date(Date.now() + 3 * DAY_MS))
    deployed.v = '0.7.0'
    expect(await detect(caught, 'prod/version', a)).toEqual([])
    repo.cleanup()
    red.repo.cleanup()
})

test('a deploy is detected, verified three times, then reported once', async () => {
    db = openDb(join(dir, `deploy-${Math.random()}.db`))
    const deployed = { v: '0.6.9' }
    const { repo, a, exec } = await versionRig(deployed, true)
    seedDb(db, {
        apps: [
            { id: 'shop', path: repo.path, tier: 'prod', remote: 'me/shop' },
        ],
    })
    const ctx = setup(VERSIONED(), { exec })
    const env = {
        db,
        ctx,
        home: dir,
        configDir: CONFIG_DIR,
        detectors: PROD_DETECTORS,
        stop: () => false,
        load: () => ({ load1: 0, cpus: 4 }),
    }
    const tick = async () => {
        ctx.advance(31_000)
        await scan(db, ctx, [{ ...a, id: 'shop' }], {
            detectors: PROD_DETECTORS,
            watchers: ['prod'],
        })
        await prodPhase.run(env)
    }
    const actions = () =>
        db
            .query<{ action: string; detail: string }, []>(
                "SELECT action, detail FROM events WHERE action LIKE 'deploy_%' ORDER BY id",
            )
            .all()
    await tick()
    expect(actions()).toEqual([])
    deployed.v = '0.7.0'
    await tick()
    expect(actions().map((e) => e.action)).toEqual(['deploy_detected'])
    expect(JSON.parse(actions()[0]!.detail).text).toBe(
        'deploy of shop detected: 0.6.9 → 0.7.0',
    )
    await tick()
    await tick()
    expect(actions().map((e) => e.action)).toEqual(['deploy_detected'])
    await tick()
    expect(actions().map((e) => e.action)).toEqual([
        'deploy_detected',
        'deploy_verified',
    ])
    await tick()
    await tick()
    expect(actions().length).toBe(2)
    const digest = buildDigest(db, { cursor: 0, sinceIso: null, baseUrl: null })
    expect(JSON.stringify(digest)).toContain(
        'shop: version 0.7.0 is online and your site works.',
    )
    repo.cleanup()
    db.close()
})

test('down pushes once when it becomes a finding and once on recovery', async () => {
    db = openDb(join(dir, `push-${Math.random()}.db`))
    seedDb(db, { apps: [{ id: 'shop', tier: 'prod' }] })
    routes = { '*': { status: 502, body: 'bad' } }
    const ctx = scheduled(setup(WATCH()))
    const options = { detectors: PROD_DETECTORS, watchers: ['prod' as const] }
    let cursor = 0
    const queue = (): number => {
        const result = queueImmediate(db, {
            cursor,
            now: ctx.now(),
            baseUrl: null,
            tierOf: () => 'prod',
        })
        cursor = result.lastEventId
        return result.queued
    }
    const run = async () => {
        ctx.advance(TICK)
        await scan(db, ctx, [app()], options)
    }
    for (let i = 0; i < 2; i++) await run()
    expect(queue()).toBe(0)
    await run()
    expect(queue()).toBe(1)
    await run()
    expect(queue()).toBe(0)
    expect(pending(db).map((p) => p.message.title)).toEqual(['shop is down'])
    routes = { '*': { body: 'ok' } }
    await run()
    expect(queue()).toBe(1)
    expect(queue()).toBe(0)
    const titles = pending(db).map((p) => p.message.title)
    expect(titles[1]).toMatch(/^shop is back, down \d+ minutes?$/)
    db.close()
})

test('production health since a time: down, content and the merged sha', async () => {
    const ctx = setup(WATCH())
    expect(
        (await productionHealthySince(ctx, app(), { since: new Date(START) }))
            .healthy,
    ).toBe(true)
    routes = { '*': { status: 500, body: 'x' } }
    ctx.advance(60_000)
    const bad = await productionHealthySince(ctx, app(), {
        since: new Date(START),
    })
    expect(bad.healthy).toBe(false)
    expect(
        (
            await productionHealthySince(setup(''), app(), {
                since: new Date(START),
            })
        ).watched,
    ).toBe(false)
})

test('assets decodes html entities in urls', async () => {
    routes = {
        '/': { body: '<html><img src="/_ipx/q_82&amp;s_280/x.webp"></html>' },
        '/_ipx/q_82&s_280/x.webp': { type: 'image/webp', body: 'x' },
        '*': { status: 404 },
    }
    const ctx = setup(WATCH())
    expect(await detect(ctx, 'prod/assets')).toEqual([])
})

test('a 403 from bot protection is not an outage', async () => {
    routes = { '*': { status: 403, body: 'challenge' } }
    const ctx = scheduled(setup(WATCH()))
    for (let i = 0; i < 4; i++) {
        expect(await detect(ctx, 'prod/down')).toEqual([])
        ctx.advance(TICK)
    }
})

test('removing the table resolves the open prod findings', async () => {
    db = openDb(join(dir, `inactive-${Math.random()}.db`))
    seedDb(db, { apps: [{ id: 'shop', tier: 'prod' }] })
    routes = { '*': { status: 500 } }
    const ctx = scheduled(setup(WATCH()))
    const options = { detectors: PROD_DETECTORS, watchers: ['prod' as const] }
    for (let i = 0; i < 3; i++) {
        ctx.advance(TICK)
        await scan(db, ctx, [app()], options)
    }
    const open = () =>
        db
            .query("SELECT COUNT(*) AS n FROM findings WHERE state = 'open'")
            .get() as { n: number }
    expect(open().n).toBe(1)
    ctx.files[CONFIG_FILE] = ''
    ctx.advance(60_000)
    await scan(db, ctx, [app()], options)
    expect(open().n).toBe(0)
    db.close()
})

test('a prod config that cannot be read keeps the open prod findings', async () => {
    db = openDb(join(dir, `broken-${Math.random()}.db`))
    seedDb(db, { apps: [{ id: 'shop', tier: 'prod' }] })
    routes = { '*': { status: 500 } }
    const ctx = scheduled(setup(WATCH()))
    const options = { detectors: PROD_DETECTORS, watchers: ['prod' as const] }
    for (let i = 0; i < 3; i++) {
        ctx.advance(TICK)
        await scan(db, ctx, [app()], options)
    }
    const open = () =>
        db
            .query("SELECT COUNT(*) AS n FROM findings WHERE state = 'open'")
            .get() as { n: number }
    expect(open().n).toBe(1)
    ctx.files[CONFIG_FILE] = '[prod.shop]\nurls = "not a list"\n'
    ctx.advance(60_000)
    const runs = await scan(db, ctx, [app()], options)
    expect(open().n).toBe(1)
    expect(
        runs.every((r) => !r.ok && r.error?.includes('prod.shop.urls')),
    ).toBe(true)
    db.close()
})

test('a version that is not a commit hash gives no sha comparison', async () => {
    const { repo, a, exec } = await versionRig({ v: '--output=/x' }, true)
    const ctx = setup(VERSIONED().replace('"package"', '"sha"'), { exec })
    ctx.setNow(new Date(Date.now() + 3 * DAY_MS))
    expect(await detect(ctx, 'prod/version', a)).toEqual([])
    expect(
        ctx.calls.some(
            (c) =>
                c.kind === 'exec' && c.args.some((x) => x.includes('--output')),
        ),
    ).toBe(false)
    repo.cleanup()
})

test('the repo side reads the remote tip, not a stale local origin/main', async () => {
    const tip = 'b'.repeat(40)
    const ctx = fakeCtx({
        exec: {
            'git ls-remote origin refs/heads/main': {
                stdout: `${tip}\trefs/heads/main\n`,
            },
            [`git cat-file -e ${tip}^{commit}`]: { code: 128 },
            'git remote get-url origin': {
                stdout: 'git@github.com:acme/shop.git',
            },
            [`gh api repos/acme/shop/contents/package.json?ref=${tip} -H Accept: application/vnd.github.raw`]:
                { stdout: '{"version":"2.0.0"}' },
            [`gh api repos/acme/shop/commits/${tip} --jq .commit.committer.date`]:
                { stdout: '2026-03-01T10:00:00Z\n' },
            [`gh run list --repo acme/shop --commit ${tip} --limit 20 --json status,conclusion`]:
                { stdout: '[{"status":"completed","conclusion":"success"}]' },
        },
    })
    const side = await repoSide(
        ctx,
        app({ remote: 'acme/shop' }),
        'package',
        '1.0.0',
    )
    expect(side).toMatchObject({
        value: '2.0.0',
        sha: tip,
        sinceIso: '2026-03-01T10:00:00Z',
        green: true,
    })
})

test('a routine tick is one request per path, the daily pass runs once a day', async () => {
    db = openDb(join(dir, `light-${Math.random()}.db`))
    seedDb(db, { apps: [{ id: 'shop', tier: 'prod' }] })
    routes = {
        '/': {
            body: '<html><head><script src="/a.js"></script></head><body>hi</body></html>',
        },
        '/pricing': { body: '<html><body>pricing</body></html>' },
        '/a.js': { type: 'text/javascript', body: 'x' },
        '*': { status: 404 },
    }
    const ctx = scheduled(setup(WATCH('paths = ["/", "/pricing"]\n')))
    const options = { detectors: PROD_DETECTORS, watchers: ['prod' as const] }
    const tick = async (advance: number): Promise<number> => {
        ctx.advance(advance)
        hits = []
        await scan(db, ctx, [app()], options)
        return hits.length
    }
    const first = await tick(TICK)
    const routine = await tick(TICK)
    const again = await tick(TICK)
    const daily = await tick(DAY_MS)
    console.log(
        `requests: first pass ${first}, 10-minute tick ${routine}, next tick ${again}, daily pass ${daily}`,
    )
    expect(routine).toBe(2)
    expect(again).toBe(2)
    expect(first).toBeGreaterThan(routine)
    expect(daily).toBeGreaterThan(routine)
    db.close()
})
