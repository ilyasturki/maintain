import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { existsSync, statSync } from 'node:fs'
import { extname, join, normalize, sep } from 'node:path'
import { BRAND } from '../core/brand.ts'
import { UsageError, UserError } from '../core/errors.ts'
import type { Db } from '../core/db.ts'
import { TransitionError } from '../core/finding.ts'
import { getMeta, setMeta } from '../core/meta.ts'
import {
    authorized,
    connected,
    created,
    delivered,
    setupPage,
} from './github.ts'
import { escaped, html } from './plain-page.ts'
import { productApi } from './product-routes.ts'
import { type Line, lines } from './passage.ts'
import type { QueryEnv } from './queries.ts'
import { mailPage } from './tell.ts'

export type ServerOptions = {
    env: QueryEnv
    port: number
    host: string
    uiDir: string | null
    token?: string | null
    onLink?: (path: string) => void
}

// Cookies ignore the port, so a dry run beside the real one keeps its own.
const cookieName = ({ ctx }: QueryEnv): string =>
    ctx.dry ? 'maintain_dry_session' : 'maintain_session'

export function isLoopbackHost(host: string): boolean {
    return LOOPBACK.has(host) || host === '::1'
}

export function requireTokenFor(host: string, token: string | null): void {
    if (!isLoopbackHost(host) && !token)
        throw new UsageError(
            `refusing to serve on ${host} without a token: anyone who can reach it could approve and undo merges. Set MAINTAIN_TOKEN, or [web] token in config.toml, or bind 127.0.0.1`,
        )
}

function equal(a: string, b: string): boolean {
    const x = new TextEncoder().encode(a)
    const y = new TextEncoder().encode(b)
    return x.length === y.length && timingSafeEqual(x, y)
}

function cookieOf(request: Request, name: string): string | null {
    for (const part of (request.headers.get('cookie') ?? '').split(';')) {
        const [key, ...rest] = part.trim().split('=')
        if (key === name) {
            try {
                return decodeURIComponent(rest.join('='))
            } catch {
                return null
            }
        }
    }
    return null
}

const SESSION_MS = 30 * 24 * 3600_000
const LOGIN_ATTEMPTS = 5
const LOGIN_WINDOW_MS = 60_000

const SECURITY_HEADERS: Record<string, string> = {
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
    'content-security-policy':
        "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; connect-src 'self'; manifest-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
}

function secured(response: Response): Response {
    const headers = new Headers(response.headers)
    for (const [name, value] of Object.entries(SECURITY_HEADERS))
        if (!headers.has(name)) headers.set(name, value)
    return new Response(response.body, {
        status: response.status,
        statusText: response.statusText,
        headers,
    })
}

function loginForm(env: QueryEnv, title: string, wrong = false): string {
    const alert = wrong ? '<p role="alert">This is not the password.</p>' : ''
    const form = `<form method="post" action="/login"><label>Password <input class="field" type="password" name="token" autocomplete="current-password" ${env.hosted && !wrong ? '' : 'autofocus '}required></label><button class="btn main" type="submit">Open</button></form>`
    return env.hosted ?
            `<h1>${title}</h1><p>A link opens ${BRAND} once, then for 30 days on that device. Ask the person who hosts it for a new one.</p><details${wrong ? ' open' : ''}><summary class="tap">I have the password</summary>${alert}${form}</details>`
        :   `<h1>${title}</h1>${alert}<p>Type the password you set for ${BRAND}, or run <code>${escaped(env.signInWith ?? `${BRAND} start`)}</code> on its computer and open the link it gives.</p>${form}`
}

async function givenToken(request: Request): Promise<string> {
    const type = request.headers.get('content-type') ?? ''
    try {
        if (type.includes('application/json')) {
            const body = (await request.json()) as { token?: unknown }
            return typeof body?.token === 'string' ? body.token : ''
        }
        return (await request.formData()).get('token')?.toString() ?? ''
    } catch {
        return ''
    }
}

function fromOwnPage(request: Request): boolean {
    const site = request.headers.get('sec-fetch-site')
    if (site) return site === 'same-origin' || site === 'none'
    return !request.headers.get('origin') || sameOrigin(request)
}

const SESSIONS_KEY = 'web_sessions'

const hashOf = (text: string): string =>
    createHash('sha256').update(text).digest('hex')

// Only hashes are stored, and a new token ends every session the old one opened.
function keptSessions(db: Db, token: string) {
    const by = hashOf(token)
    const sessions = new Map<string, number>()
    const read = JSON.parse(getMeta(db, SESSIONS_KEY) ?? 'null') as {
        by: string
        sessions: [string, number][]
    } | null
    if (read?.by === by)
        for (const [id, expires] of read.sessions) sessions.set(id, expires)
    const save = (): void =>
        setMeta(
            db,
            SESSIONS_KEY,
            JSON.stringify({ by, sessions: [...sessions] }),
        )
    return {
        get: (id: string) => sessions.get(hashOf(id)),
        set(id: string, expires: number) {
            sessions.set(hashOf(id), expires)
            save()
        },
        delete(id: string) {
            sessions.delete(hashOf(id))
            save()
        },
        prune(now: number) {
            for (const [key, expires] of sessions)
                if (expires <= now) sessions.delete(key)
        },
    }
}

function createGate(token: string, env: QueryEnv) {
    const cookie = cookieName(env)
    const sessions = keptSessions(env.db, token)
    let attempts: number[] = []

    const links = new Set<string>()

    function issueLink(): string {
        const nonce = randomBytes(24).toString('hex')
        links.add(nonce)
        return `/login/${nonce}`
    }

    function open(request: Request, url: URL, now: number): Response {
        sessions.prune(now)
        const id = randomBytes(32).toString('hex')
        sessions.set(id, now + SESSION_MS)
        const secure =
            request.headers.get('x-forwarded-proto') === 'https'
            || url.protocol === 'https:'
        return new Response(null, {
            status: 303,
            headers: {
                location: '/',
                'set-cookie': `${cookie}=${id}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${SESSION_MS / 1000}${secure ? '; Secure' : ''}`,
                'cache-control': 'no-store',
            },
        })
    }

    function useLink(request: Request, url: URL): Response {
        const nonce = url.pathname.slice('/login/'.length)
        if (request.method !== 'GET' || !links.delete(nonce))
            return html(
                loginForm(
                    env,
                    env.hosted ?
                        'This link has already been used, or is over.'
                    :   'This link has already been used.',
                ),
                401,
            )
        return open(request, url, env.ctx.now().getTime())
    }

    const bearer = (request: Request): boolean => {
        const given = /^Bearer (.+)$/.exec(
            request.headers.get('authorization') ?? '',
        )?.[1]
        return Boolean(given) && equal(given as string, token)
    }

    function valid(request: Request): boolean {
        if (bearer(request)) return true
        const id = cookieOf(request, cookie)
        if (!id) return false
        const expires = sessions.get(id)
        if (expires === undefined) return false
        if (expires <= env.ctx.now().getTime()) {
            sessions.delete(id)
            return false
        }
        return true
    }

    async function login(request: Request, url: URL): Promise<Response> {
        if (request.method === 'GET' || request.method === 'HEAD')
            return html(loginForm(env, `Open ${BRAND}`))
        if (request.method !== 'POST')
            return new Response('Method not allowed', { status: 405 })
        if (!fromOwnPage(request))
            return new Response('Forbidden', { status: 403 })
        const now = env.ctx.now().getTime()
        attempts = attempts.filter((at) => at > now - LOGIN_WINDOW_MS)
        if (attempts.length >= LOGIN_ATTEMPTS) {
            const wait = Math.ceil(
                ((attempts[0] as number) + LOGIN_WINDOW_MS - now) / 1000,
            )
            const response = html(
                '<h1>Too many tries.</h1><p>Wait a minute, then <a class="tap" href="/login">try again</a>.</p>',
                429,
            )
            response.headers.set('retry-after', String(Math.max(1, wait)))
            return response
        }
        attempts.push(now)
        if (!equal(await givenToken(request), token))
            return html(loginForm(env, `Open ${BRAND}`, true), 401)
        sessions.prune(now)
        return open(request, url, now)
    }

    return { valid, bearer, login, issueLink, useLink }
}

function json(body: unknown, status = 200): Response {
    return new Response(JSON.stringify(body), {
        status,
        headers: {
            'content-type': 'application/json',
            'cache-control': 'no-store',
        },
    })
}

const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]'])

function hostIsAllowed(request: Request, boundHost: string): boolean {
    if (!LOOPBACK.has(boundHost) && boundHost !== '::1') return true
    const host = request.headers.get('host') ?? ''
    return LOOPBACK.has(host.replace(/:\d+$/, ''))
}

function sameOrigin(request: Request): boolean {
    const origin = request.headers.get('origin')
    if (!origin) return false
    try {
        return new URL(origin).host === request.headers.get('host')
    } catch {
        return false
    }
}

async function api(
    request: Request,
    url: URL,
    env: QueryEnv,
    hasToken: boolean,
): Promise<Response> {
    const parts = url.pathname.split('/').filter(Boolean).slice(1)
    // A host that calls with the token is no browser, so no page can forge it.
    if (
        request.method === 'POST'
        && !hasToken
        && (request.headers.get('x-maintain') !== '1' || !sameOrigin(request))
    )
        return json(
            {
                error: 'forbidden: a same-origin request with the x-maintain header is required',
            },
            403,
        )
    return (
        (await productApi(env, request, url, parts))
        ?? json({ error: 'not found' }, 404)
    )
}

const TYPES: Record<string, string> = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.svg': 'image/svg+xml',
    '.json': 'application/json',
    '.webmanifest': 'application/manifest+json',
    '.ico': 'image/x-icon',
    '.png': 'image/png',
    '.txt': 'text/plain; charset=utf-8',
    '.woff2': 'font/woff2',
}

function isFile(path: string): boolean {
    try {
        return statSync(path).isFile()
    } catch {
        return false
    }
}

function serveUi(uiDir: string | null, pathname: string): Response {
    if (!uiDir)
        return new Response('The UI is not built: run `bun run build:ui`.', {
            status: 404,
        })
    const root = normalize(uiDir)
    const target = normalize(join(root, pathname))
    const inside = target.startsWith(root + sep) && isFile(target)
    if (!inside && pathname.startsWith('/look/'))
        return new Response('There is nothing here', { status: 404 })
    const path = inside ? target : join(uiDir, 'index.html')
    return new Response(Bun.file(path), {
        headers: {
            'content-type': TYPES[extname(path)] ?? 'application/octet-stream',
        },
    })
}

const LONG = /\/(live|setup|choose|add|start|export|folder|say|key)$/

export function startServer(options: ServerOptions): Bun.Server<Line> {
    requireTokenFor(options.host, options.token ?? null)
    const gate = options.token ? createGate(options.token, options.env) : null
    if (gate) options.onLink?.(gate.issueLink())
    async function handle(request: Request, env: QueryEnv): Promise<Response> {
        const url = new URL(request.url)
        try {
            if (url.pathname === '/healthz') {
                options.env.db.query('SELECT 1').get()
                return json({ ok: true })
            }
            // GitHub leads here without the session, and each checks what it brings.
            if (url.pathname === '/github/webhook')
                return await delivered(options.env, request)
            if (request.method === 'GET') {
                if (url.pathname === '/github/created')
                    return await created(options.env, url)
                if (url.pathname === '/github/connected')
                    return await connected(options.env, url)
                if (url.pathname === '/github/authorized')
                    return await authorized(options.env, url)
            }
            // Each link of a mail brings its own key.
            if (url.pathname.startsWith('/mail/')) {
                const page = mailPage(options.env, request, url)
                if (page) return page
            }
            if (gate && url.pathname === '/login')
                return await gate.login(request, url)
            if (
                gate
                && url.pathname === '/login/link'
                && request.method === 'POST'
            )
                return gate.valid(request) ?
                        json({ path: gate.issueLink() })
                    :   json({ error: 'unauthorized' }, 401)
            if (gate && url.pathname.startsWith('/login/'))
                return gate.useLink(request, url)
            // The page that asks for the password wears the same face.
            if (gate && url.pathname.startsWith('/look/'))
                return serveUi(options.uiDir, url.pathname)
            if (gate && !gate.valid(request))
                return (
                        url.pathname === '/api'
                            || url.pathname.startsWith('/api/')
                    ) ?
                        json(
                            {
                                error: 'unauthorized: log in at /login first',
                            },
                            401,
                        )
                    :   html(loginForm(options.env, `Open ${BRAND}`), 401)
            if (url.pathname === '/api' || url.pathname.startsWith('/api/')) {
                if (!hostIsAllowed(request, options.host))
                    return json(
                        { error: 'forbidden: unexpected Host header' },
                        403,
                    )
                return await api(
                    request,
                    url,
                    env,
                    gate?.bearer(request) ?? false,
                )
            }
            const tried = /^\/try\/([^/]+)$/.exec(url.pathname)?.[1]
            if (tried && env.trials) {
                if (request.method === 'POST' && !fromOwnPage(request))
                    return new Response('Forbidden', { status: 403 })
                if (request.method === 'GET' || request.method === 'POST')
                    return await env.trials.entrance(
                        env,
                        request,
                        decodeURIComponent(tried),
                    )
            }
            if (request.method !== 'GET' && request.method !== 'HEAD')
                return new Response('Method not allowed', { status: 405 })
            if (url.pathname === '/github/setup')
                return await setupPage(options.env, request)
            return serveUi(options.uiDir, url.pathname)
        } catch (error) {
            if (error instanceof TransitionError)
                return json({ error: error.message }, 409)
            if (error instanceof UsageError)
                return json({ error: error.message }, 400)
            if (error instanceof UserError)
                return json({ error: error.message }, 404)
            if (error instanceof URIError)
                return json({ error: 'There is nothing here' }, 404)
            options.env.ctx.log('error', String(error))
            return json(
                {
                    error: 'Something went wrong. Try again in a moment',
                },
                500,
            )
        }
    }

    return Bun.serve<Line>({
        port: options.port,
        hostname: options.host,
        websocket: lines,
        async fetch(request, server) {
            const { trials } = options.env
            if (trials) {
                const trial = await trials.answer(request, server)
                if (trial !== null) return trial
            }
            // Live feeds stay open, and copying or reading an app can take minutes.
            if (LONG.test(new URL(request.url).pathname))
                server.timeout(request, 0)
            const trialAt = trials?.originFor(request, server) ?? null
            return secured(await handle(request, { ...options.env, trialAt }))
        },
    })
}

export function embeddedUiDir(sourceDir: string): string | null {
    const dir =
        sourceDir.startsWith('/$bunfs') ?
            join(sourceDir, 'dist')
        :   join(sourceDir, '..', 'ui', 'dist')
    return existsSync(join(dir, 'index.html')) ? dir : null
}
