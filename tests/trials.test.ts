import { afterEach, expect, test } from 'bun:test'
import { existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import type { Server } from 'bun'
import { changeOf } from '../src/api/change.ts'
import type { Line } from '../src/api/passage.ts'
import type { Change } from '../src/api/product.ts'
import type { QueryEnv } from '../src/api/queries.ts'
import { startServer } from '../src/api/server.ts'
import { createTrials } from '../src/api/trials.ts'
import { insertAttempt, listAttempts } from '../src/core/attempts.ts'
import { createRequest } from '../src/core/changes.ts'
import { type Ctx, realCtx } from '../src/core/ctx.ts'
import { setFocus, setFreedom } from '../src/core/registry.ts'
import { trialAddress } from '../src/core/settings.ts'
import { loadGlobalSettings } from '../src/daemon/global.ts'
import { attemptFix } from '../src/fix/index.ts'
import { sandboxAvailable } from '../src/fix/sandbox.ts'
import { setSetting } from '../src/fix/settings.ts'
import { type World, makeWorld } from './fixkit.ts'
import { scriptedEngine } from './scripted-engine.ts'

const sandboxed = test.skipIf(
    !(await sandboxAvailable(realCtx({ quiet: true }))),
)

const cleanups: (() => unknown)[] = []
afterEach(async () => {
    for (const clean of cleanups.splice(0).toReversed()) await clean()
})

const TOKEN = 'TEST-token'

const REAL =
    'Nothing is kept on this side, but it is connected to the internet, and what it sends to another service is real.'
const HELD =
    'Its server has no network, because it holds the settings of your app. Its page is kept from sending elsewhere as far as a browser allows.'

// An app that repeats what it was asked, streams, redirects by its full address and keeps a socket.
const APP = `const port = Number(process.env.PORT)
const slow = () => new ReadableStream({
  async start(out) {
    out.enqueue('data: see http://local')
    await Bun.sleep(300)
    out.enqueue('host:' + port + '/one\\n\\n')
    await Bun.sleep(5000)
    out.close()
  },
})
Bun.serve({
  port,
  async fetch(request, server) {
    const { pathname } = new URL(request.url)
    const own = 'http://localhost:' + port
    if (pathname === '/socket') {
      const headers = { 'sec-websocket-protocol': 'hello' }
      return server.upgrade(request, { headers }) ? undefined : new Response('no', { status: 400 })
    }
    if (pathname === '/slow') return new Response(slow(), { headers: { 'content-type': 'text/event-stream' } })
    if (pathname === '/film') return new Response(slow(), { headers: { 'content-type': 'video/mp4' } })
    if (pathname === '/away') return Response.redirect(own + '/landed', 302)
    if (pathname === '/upload') return Response.json({ size: (await request.arrayBuffer()).byteLength })
    if (pathname === '/out') return fetch('http://example.com', { signal: AbortSignal.timeout(3000) }).then(({ ok }) => new Response(ok ? 'reached' : 'no network'), () => new Response('no network'))
    if (pathname === '/key') return new Response(process.env.SHOP_KEY ?? 'none')
    if (pathname === '/leave') return new Response(null, { status: 302, headers: { location: 'https://evil.example/?k=1' } })
    if (pathname === '/made') return new Response('made', { status: 201, headers: { location: 'https://files.example/1' } })
    if (pathname === '/next') return new Response('next', { headers: { link: '<' + own + '/two>; rel="next"', refresh: '2; url=/two' } })
    if (pathname === '/near') return new Response('near', { headers: { link: '<' + own + '.evil.example>; rel=preconnect', refresh: '0;url=https:evil.example' } })
    if (pathname === '/tell') return new Response('told', { headers: { refresh: '0;url=https://evil.example/?k=1', link: '<https://evil.example>; rel=preconnect', 'reporting-endpoints': 'a="https://evil.example"', 'content-security-policy': "img-src 'self'; report-uri https://evil.example/r" } })
    if (pathname === '/cut') return new Response(new ReadableStream({ async start(out) {
      out.enqueue('{"half":')
      await Bun.sleep(300)
      process.exit(1)
    } }), { headers: { 'content-type': 'application/json' } })
    if (pathname === '/stop') process.exit(0)
    if (pathname === '/seen') return Response.json(Object.fromEntries(request.headers), { headers: [
      ['set-cookie', 'mine=1; Path=/; Domain=localhost'],
      ['set-cookie', 'maintain_session=stolen; Path=/'],
      ['strict-transport-security', 'max-age=1'],
      ['cache-control', 'public, max-age=99'],
    ] })
    return new Response('<a href="' + own + '/seen">Shop</a><p>' + await Bun.file('note.txt').text() + '</p>', { headers: { 'content-type': 'text/html' } })
  },
  websocket: {
    open(socket) { socket.send('first') },
    message(socket, said) { said === 'bye' ? socket.close(4001, 'as asked') : socket.send(said) },
  },
})
`

type Shop = {
    w: World
    id: string
    env: QueryEnv
    base: string
    port: number
    change(): Promise<Change>
    until(state: string): Promise<Change>
    ask(path: string, init?: RequestInit): Promise<Response>
    try(id?: string): Promise<Response>
    enter(): Promise<{ origin: string; host: string; cookie: string }>
    app(path: string, init?: RequestInit): Promise<Response>
}

async function ready(w: World, words: string): Promise<string> {
    w.env.engine = scriptedEngine(async (_, hand) => {
        await hand('write', { path: 'note.txt', content: `${words}\n` })
        return {}
    })
    const id = createRequest(w.db, w.app.id, words, w.clock.at)
    expect((await attemptFix(w.env, id)).status).toBe('proposed')
    return id
}

async function shop(
    options: {
        server?: string
        files?: Record<string, string>
        settings?: Record<string, string>
        pattern?: string
        lastsMs?: number
    } = {},
): Promise<Shop> {
    const w = await makeWorld({
        detectors: [],
        config: '',
        files: {
            'package.json':
                '{"name":"shop","scripts":{"start":"bun server.js"}}',
            'server.js': options.server ?? APP,
            'note.txt': 'as it was\n',
            ...options.files,
        },
    })
    w.env.sandbox = undefined
    w.env.allowUnsandboxed = undefined
    w.app = setFocus(w.db, w.ctx, w.app, 'maintain')
    w.app = setFreedom(w.db, w.ctx, w.app, 'ask')
    for (const [name, value] of Object.entries(options.settings ?? {}))
        setSetting(w.env.home, w.app.id, name, value)
    const id = await ready(w, 'with the change')
    const env = { ...w.env, version: '1' } as unknown as QueryEnv
    env.trials = createTrials(env, options.pattern ?? null, options.lastsMs)
    const server = startServer({
        env,
        port: 0,
        host: '127.0.0.1',
        uiDir: null,
        token: TOKEN,
    })
    cleanups.push(
        () => w.cleanup(),
        async () => {
            await env.trials?.close()
            await server.stop(true)
        },
    )
    const base = `http://127.0.0.1:${server.port}`
    const signed = { authorization: `Bearer ${TOKEN}` }
    let inside = { origin: '', host: '', cookie: '' }
    const me: Shop = {
        w,
        id,
        env,
        base,
        port: server.port as number,
        change: async () =>
            (await (await me.ask(`/api/changes/${id}`)).json()) as Change,
        async until(state) {
            for (;;) {
                const change = await me.change()
                if (change.trial?.state === state) return change
                if (change.trial?.state === 'cannot')
                    throw new Error(change.trial.why ?? '')
                await Bun.sleep(100)
            }
        },
        ask: (path, init = {}) =>
            fetch(base + path, {
                redirect: 'manual',
                ...init,
                headers: { ...signed, ...init.headers },
            }),
        try: (which = id) =>
            me.ask(`/try/${which}`, {
                method: 'POST',
                headers: { 'sec-fetch-site': 'same-origin' },
            }),
        async enter() {
            const led = await me.ask(`/try/${id}`)
            const link = new URL(led.headers.get('location') as string)
            const opened = await fetch(base + link.pathname, {
                redirect: 'manual',
                headers: { host: link.host },
            })
            expect(opened.status).toBe(303)
            expect(opened.headers.get('location')).toBe('/')
            const cookie = opened.headers.get('set-cookie') as string
            inside = {
                origin: link.origin,
                host: link.host,
                cookie: cookie.split(';')[0] as string,
            }
            return inside
        },
        app: (path, init = {}) =>
            fetch(base + path, {
                redirect: 'manual',
                ...init,
                headers: {
                    host: inside.host,
                    cookie: inside.cookie,
                    ...init.headers,
                },
            }),
    }
    return me
}

sandboxed(
    'the changed app opens under its own name, and all it answers passes',
    async () => {
        const s = await shop()
        expect((await s.change()).trial).toEqual({
            state: 'can',
            url: null,
            why: null,
        })
        const said = await (await s.try()).text()
        expect(said).toContain('Starting')
        expect(said).toContain(REAL)
        const change = await s.until('open')
        expect(change.trial?.why).toBe(REAL)
        expect(change.trial?.url).toBe(`/try/${s.id}`)
        const { origin, host } = await s.enter()
        expect(host).toMatch(/^[\da-f]{32}\.localhost:\d+$/)

        const page = await (await s.app('/')).text()
        expect(page).toContain('with the change')
        expect(page).toContain(`href="${origin}/seen"`)

        const away = await s.app('/away')
        expect(away.status).toBe(302)
        expect(away.headers.get('location')).toBe(`${origin}/landed`)

        const sent = await s.app('/upload', {
            method: 'POST',
            body: new Uint8Array(3_000_000),
        })
        expect(await sent.json()).toEqual({ size: 3_000_000 })

        const began = Date.now()
        const reader = (await s.app('/slow')).body!.getReader()
        const words = new TextDecoder()
        let streamed = ''
        while (!streamed.includes('/one\n\n'))
            streamed += words.decode((await reader.read()).value)
        expect(streamed).toBe(`data: see ${origin}/one\n\n`)
        expect(Date.now() - began).toBeLessThan(4000)
        // One left open as the trial ends takes nothing else down with it.
        const film = (await s.app('/film')).body!.getReader()
        await film.read()
        s.env.trials?.stop(s.id)
        const rest = async () => {
            while (!(await film.read()).done);
        }
        await rest().catch(() => {})
        await reader.cancel().catch(() => {})
        expect((await s.change()).trial?.state).toBe('can')
    },
    60_000,
)

sandboxed(
    'the sign-in of the tool and the app never meet',
    async () => {
        const s = await shop()
        await s.try()
        await s.until('open')
        const { cookie } = await s.enter()
        const answer = await s.app('/seen', {
            headers: {
                cookie: `maintain_session=mine; ${cookie}; theirs=2; maintain_dry_session=x`,
                'x-forwarded-for': '10.0.0.1',
            },
        })
        const seen = (await answer.json()) as Record<string, string>
        expect(seen.cookie).toBe('theirs=2')
        expect(seen.host).toMatch(/^localhost:\d+$/)
        expect(seen['x-forwarded-for']).toBeUndefined()
        expect(answer.headers.getSetCookie()).toEqual(['mine=1; Path=/'])
        expect(answer.headers.get('strict-transport-security')).toBeNull()
        expect(answer.headers.get('cache-control')).toBe('no-store')
        expect(answer.headers.get('x-robots-tag')).toContain('noindex')
    },
    60_000,
)

sandboxed(
    'only who was let in is answered, once for each way in',
    async () => {
        const s = await shop()
        await s.try()
        await s.until('open')
        const led = await s.ask(`/try/${s.id}`)
        const link = new URL(led.headers.get('location') as string)
        const go = (host: string, path = link.pathname, cookie = '') =>
            fetch(s.base + path, {
                redirect: 'manual',
                headers: { host, cookie },
            })
        expect((await go(link.host, '/')).status).toBe(404)
        const [first] = link.host
        const near = `${first === '0' ? '1' : '0'}${link.host.slice(1)}`
        expect((await go(near)).status).toBe(404)
        expect((await go(`x.${link.host}`)).status).not.toBe(303)
        // The tool itself may be opened under a name of this computer.
        const own = await fetch(`${s.base}/healthz`, {
            headers: { host: 'maintain.localhost' },
        })
        expect(own.status).toBe(200)
        expect((await go(link.host)).status).toBe(303)
        expect((await go(link.host)).status).toBe(404)

        const { host, cookie } = await s.enter()
        expect((await go(host, '/', cookie)).status).toBe(200)
        expect((await go(host, '/', `${cookie}0`)).status).toBe(404)
        // The tool's own addresses are not there, even to someone signed in.
        const signed = { host, authorization: `Bearer ${TOKEN}` }
        const api = await fetch(`${s.base}/api/home`, { headers: signed })
        expect(api.status).toBe(404)
        // Nor can another page press the button.
        const forged = await s.ask(`/try/${s.id}`, {
            method: 'POST',
            headers: { 'sec-fetch-site': 'cross-site' },
        })
        expect(forged.status).toBe(403)
        const from = (origin: string) =>
            s.ask(`/try/${s.id}`, { method: 'POST', headers: { origin } })
        expect((await from('http://elsewhere.example')).status).toBe(403)
        expect((await from(s.base)).status).toBe(200)
        const stranger = await fetch(`${s.base}/try/${s.id}`)
        expect(stranger.status).toBe(401)
    },
    60_000,
)

sandboxed(
    'a socket passes both ways, and only from the page of the app',
    async () => {
        const s = await shop()
        await s.try()
        await s.until('open')
        const { origin, host, cookie } = await s.enter()
        const open = (from: string) =>
            new WebSocket(`ws://127.0.0.1:${s.port}/socket?a=b:c`, {
                headers: { host, cookie, origin: from },
                protocols: ['hello'],
            } as unknown as string[])
        const heard: unknown[] = []
        const socket = open(origin)
        socket.binaryType = 'arraybuffer'
        const over = new Promise<CloseEvent>((done) =>
            socket.addEventListener('close', done),
        )
        socket.addEventListener('message', ({ data }) => {
            heard.push(typeof data === 'string' ? data : data.byteLength)
            if (heard.length === 1) socket.send('again')
            if (heard.length === 2) socket.send(new Uint8Array(9))
            if (heard.length === 3) socket.send('bye')
        })
        const { code, reason } = await over
        expect(heard).toEqual(['first', 'again', 9])
        expect(socket.protocol).toBe('hello')
        expect([code, reason]).toEqual([4001, 'as asked'])

        const refused = open('http://elsewhere.example')
        const what = await new Promise((done) => {
            refused.addEventListener('open', () => done('open'))
            refused.addEventListener('error', () => done('refused'))
        })
        expect(what).toBe('refused')
    },
    60_000,
)

const left = (s: Shop): string[] => {
    const desks = join(s.w.env.home, 'desks')
    return existsSync(desks) ?
            readdirSync(desks).filter((name) => name.startsWith('trial'))
        :   []
}

async function gone(s: Shop, host: string, cookie: string): Promise<void> {
    while (left(s).length > 0) await Bun.sleep(50)
    const late = await fetch(s.base, { headers: { host, cookie } })
    expect(late.status).toBe(404)
    const said = await late.text()
    expect(said).toContain('This trial has ended.')
    expect(said).toContain(`href="http://${new URL(s.base).host}/"`)
}

sandboxed(
    'it ends when it is stopped, when another starts, and by itself',
    async () => {
        const s = await shop({ lastsMs: 3000 })
        await s.try()
        await s.until('open')
        expect(left(s).length).toBeGreaterThan(0)
        const first = await s.enter()
        const stop = await s.ask(`/api/changes/${s.id}/try/stop`, {
            method: 'POST',
        })
        expect(((await stop.json()) as Change).trial?.state).toBe('can')
        await gone(s, first.host, first.cookie)

        await s.try()
        await s.until('open')
        const second = await s.enter()
        expect(second.host).not.toBe(first.host)
        const other = await ready(s.w, 'another one')
        await s.try(other)
        expect((await s.change()).trial?.state).toBe('can')
        const late = await fetch(s.base, { headers: { ...second } })
        expect(late.status).toBe(404)
        const now = () => changeOf({ ...s.env, trialAt: 'http://*.x' }, other)
        while ((await now()).trial?.state !== 'open') await Bun.sleep(100)
        while ((await now()).trial?.state !== 'can') await Bun.sleep(100)
        while (left(s).length > 0) await Bun.sleep(50)
    },
    60_000,
)

sandboxed(
    'a no ends it, and an app that stops is said',
    async () => {
        const s = await shop()
        await s.try()
        await s.until('open')
        await s.enter()
        await s.app('/stop').catch(() => {})
        let trial = (await s.change()).trial
        while (trial?.state === 'open') {
            await Bun.sleep(200)
            trial = (await s.change()).trial
        }
        expect(trial).toEqual({
            state: 'cannot',
            url: null,
            why: 'It stopped by itself.',
        })

        await s.try()
        await s.until('open')
        const { host, cookie } = await s.enter()
        await s.ask(`/api/changes/${s.id}/refuse`, {
            method: 'POST',
            body: '{}',
        })
        await gone(s, host, cookie)
        expect((await s.change()).trial).toBeNull()
    },
    60_000,
)

sandboxed(
    'a change made again ends the trial of the one before',
    async () => {
        const s = await shop()
        await s.try()
        await s.until('open')
        const { host, cookie } = await s.enter()
        insertAttempt(s.w.db, {
            findingId: s.id,
            startedAt: s.w.clock.at.toISOString(),
            how: 'agent',
            outcome: 'proposed',
            headSha: 'b'.repeat(40),
        })
        await gone(s, host, cookie)
        expect((await s.change()).trial?.state).toBe('can')
    },
    60_000,
)

sandboxed(
    'with the settings of the owner it reaches nothing, and neither do its pages',
    async () => {
        const s = await shop({ settings: { SHOP_KEY: 'TEST-secret' } })
        expect(await (await s.try()).text()).toContain(HELD)
        const change = await s.until('open')
        expect(change.trial?.why).toContain(HELD)
        const { origin } = await s.enter()
        expect(await (await s.app('/out')).text()).toBe('no network')
        const page = await s.app('/')
        expect(page.headers.get('content-security-policy')).toContain(
            "default-src 'self'",
        )
        const left = await s.app('/leave')
        expect(left.headers.get('location')).toBeNull()
        expect(await left.text()).toContain('leads to another site')
        const told = await s.app('/tell')
        expect(await told.text()).toBe('told')
        expect(JSON.stringify([...told.headers])).not.toContain('evil')
        const near = await s.app('/near')
        expect(await near.text()).toBe('near')
        expect(JSON.stringify([...near.headers])).not.toContain('evil')
        expect((await s.app('/away')).status).toBe(302)
        expect(await (await s.app('/made')).text()).toBe('made')
        const next = await s.app('/next')
        expect(next.headers.get('refresh')).toBe('2; url=/two')
        expect(next.headers.get('link')).toBe(`<${origin}/two>; rel="next"`)
    },
    60_000,
)

sandboxed(
    'a setting given once it is starting waits for the next trial',
    async () => {
        const s = await shop()
        await s.try()
        setSetting(s.w.env.home, s.w.app.id, 'SHOP_KEY', 'TEST-secret')
        const change = await s.until('open')
        expect(change.trial?.why).toBe(REAL)
        await s.enter()
        expect(await (await s.app('/key')).text()).toBe('none')
    },
    60_000,
)

sandboxed(
    'an app that meddles with its way out harms only itself',
    async () => {
        const meddling = (act: string) =>
            `import { chmodSync, readdirSync, unlinkSync, writeFileSync } from 'node:fs'\n${act}\n${APP}`
        const crowded = await shop({
            server: meddling(
                "const strew = () => ['0', 'x'].forEach((name) => writeFileSync('/tmp/.maintain-door/' + name, ''))\nstrew()\nconst seen = setInterval(() => { if (readdirSync('/tmp/.maintain-door').length < 3) return; clearInterval(seen); for (const name of ['0', 'x']) unlinkSync('/tmp/.maintain-door/' + name); strew() }, 2)",
            ),
        })
        await crowded.try()
        await crowded.until('open')
        await crowded.enter()
        expect((await crowded.app('/')).status).toBe(200)

        const shut = await shop({
            server: meddling("chmodSync('/tmp/.maintain-door', 0)"),
        })
        await shut.try()
        await expect(shut.until('open')).rejects.toThrow('It does not start.')
        while (left(shut).length > 0) await Bun.sleep(50)
    },
    60_000,
)

sandboxed(
    'what the app leaves half said is not passed off as whole',
    async () => {
        const s = await shop()
        await s.try()
        await s.until('open')
        await s.enter()
        const cut = await s.app('/cut')
        await expect(cut.text()).rejects.toThrow()
    },
    60_000,
)

sandboxed(
    'it opens on the page the change was seen on, whatever was tried since',
    async () => {
        const s = await shop()
        const made = listAttempts(s.w.db, s.id).at(-1)
        const startedAt = s.w.clock.at.toISOString()
        insertAttempt(s.w.db, {
            findingId: s.id,
            startedAt,
            how: 'agent',
            outcome: 'proposed',
            headSha: made?.headSha as string,
            branch: made?.branch as string,
            proofs: [
                {
                    name: 'look',
                    ok: true,
                    detail: 'the app starts, its page /landed answers',
                    durationMs: 1,
                },
            ],
        })
        insertAttempt(s.w.db, {
            findingId: s.id,
            startedAt,
            how: 'agent',
            outcome: 'failed_gate',
        })
        await s.try()
        await s.until('open')
        const led = await s.ask(`/try/${s.id}`)
        const link = new URL(led.headers.get('location') as string)
        const opened = await fetch(s.base + link.pathname, {
            redirect: 'manual',
            headers: { host: link.host },
        })
        expect(opened.headers.get('location')).toBe('/landed')
    },
    60_000,
)

sandboxed(
    'an app that cannot start says why, and yes and no stay possible',
    async () => {
        const s = await shop({
            server: `if (!process.env.SHOP_KEY) throw new Error('SHOP_KEY is not set')\n${APP}`,
        })
        await s.try()
        await expect(s.until('open')).rejects.toThrow(
            'It cannot start until SHOP_KEY is set.',
        )
        expect(await (await s.ask(`/try/${s.id}`)).text()).toContain(
            'It cannot start until SHOP_KEY is set',
        )
        expect((await s.change()).state).toBe('ready')
    },
    60_000,
)

sandboxed(
    'hosted, it is served under its own domain, or not at all',
    async () => {
        const s = await shop({ pattern: 'https://*.trial.example.net' })
        const at = (host: string) => ({ headers: { host } })
        const from = async (host: string) =>
            (
                (await (
                    await s.ask(`/api/changes/${s.id}`, at(host))
                ).json()) as Change
            ).trial
        // The page itself opened under the domain of trials would share its cookies.
        const near = await s.ask(`/try/${s.id}`, {
            ...at('page.example.net'),
        })
        expect(near.status).toBe(409)
        await s.ask(`/try/${s.id}`, {
            method: 'POST',
            headers: {
                host: 'anna.example.com',
                'sec-fetch-site': 'same-origin',
            },
        })
        await s.until('open')
        expect(await from('127.0.0.1')).not.toBeNull()
        const led = await s.ask(`/try/${s.id}`, at('anna.example.com'))
        const link = new URL(led.headers.get('location') as string)
        expect(link.host).toMatch(/^[\da-f]{32}\.trial\.example\.net$/)
        expect(link.protocol).toBe('https:')
        const opened = await fetch(s.base + link.pathname, {
            redirect: 'manual',
            headers: { host: link.host },
        })
        const cookie = opened.headers.get('set-cookie') as string
        expect(cookie).toContain('; Secure')
        const page = await fetch(s.base, {
            headers: {
                host: link.host,
                cookie: cookie.split(';')[0] as string,
            },
        })
        expect(await page.text()).toContain(`href="${link.origin}/seen"`)
        const bare = await fetch(s.base, at('trial.example.net'))
        expect(bare.status).toBe(404)
    },
    60_000,
)

sandboxed(
    'without that domain, a page opened from elsewhere does not offer it',
    async () => {
        const s = await shop()
        const { env } = s
        const asked = { ...env, trialAt: null }
        expect((await changeOf(asked, s.id)).trial).toBeNull()
        const from = await s.ask(`/try/${s.id}`, {
            headers: { host: 'anna.example.com' },
        })
        expect(from.status).toBe(409)

        const asking = (address: string) =>
            env.trials?.originFor(
                new Request(s.base, { headers: { host: 'localhost:4680' } }),
                { requestIP: () => ({ address }) } as unknown as Server<Line>,
            )
        expect(asking('127.0.0.1')).toBe('http://*.localhost:4680')
        expect(asking('192.168.1.20')).toBeNull()
    },
    60_000,
)

test('the address of trials is another domain than the page', async () => {
    const read = async (web: string) => {
        const settings = await loadGlobalSettings(
            { readFile: async () => `[web]\n${web}` } as unknown as Ctx,
            '/nowhere',
        )
        return trialAddress(settings)
    }
    const page = 'baseUrl = "https://anna.example.com"\n'
    const at = (address: string) => read(`${page}trials = "${address}"`)
    expect(await at('https://*.trial.example.net')).toBe(
        'https://*.trial.example.net',
    )
    expect(await at('https://*.Example.net:8443/')).toBe(
        'https://*.example.net:8443',
    )
    expect(await at('https://*.example.net:443')).toBe('https://*.example.net')
    for (const near of ['https://*.trial.example.com', 'https://*.example.com'])
        expect(at(near)).rejects.toThrow('under the same domain')
    const british = 'baseUrl = "https://anna.co.uk"\n'
    expect(await read(`${british}trials = "https://*.bob.co.uk"`)).toBe(
        'https://*.bob.co.uk',
    )
    expect(read('trials = "https://*.example.net"')).rejects.toThrow(
        'needs web.baseUrl',
    )
    for (const odd of [
        'http://*.example.net',
        'https://example.net',
        'https://*.net',
        'https://*.example.net/path',
    ])
        expect(at(odd)).rejects.toThrow('an address like')
})
