import { expiryFrom } from '../core/expiry.ts'
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { existsSync, statSync } from 'node:fs'
import { extname, join, normalize, sep } from 'node:path'
import { BRAND } from '../core/brand.ts'
import { UsageError, UserError } from '../core/errors.ts'
import { runDoctor } from '../daemon/doctor.ts'
import {
    TransitionError,
    resolveFindingId,
    setIntent,
    transition,
} from '../core/finding.ts'
import type { Db } from '../core/db.ts'
import { getMeta, setGlobalPause, setMeta } from '../core/meta.ts'
import { requireApp, setMode, setPaused, setTier } from '../core/registry.ts'
import {
    INTENTS,
    type Intent,
    MODES,
    type Mode,
    TIERS,
    type Tier,
} from '../core/types.ts'
import { getFindingDiff } from './diff.ts'
import { actNow } from './now.ts'
import { productApi } from './product-routes.ts'
import {
    type QueryEnv,
    getAppDetail,
    getFindingDetail,
    getInbox,
    getStatus,
    listAppSummaries,
    listEventsPage,
    listFindings,
} from './queries.ts'
import type { FindingFilters } from './types.ts'

export type ServerOptions = {
    env: QueryEnv
    port: number
    host: string
    uiDir: string | null
    token?: string | null
    onLink?: (path: string) => void
}

export const COOKIE = 'maintain_session'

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
        "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
}

function secured(response: Response): Response {
    const headers = new Headers(response.headers)
    for (const [name, value] of Object.entries(SECURITY_HEADERS))
        headers.set(name, value)
    return new Response(response.body, {
        status: response.status,
        statusText: response.statusText,
        headers,
    })
}

function html(body: string, status = 200): Response {
    return new Response(
        `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${BRAND}</title></head><body>${body}</body></html>`,
        {
            status,
            headers: {
                'content-type': 'text/html; charset=utf-8',
                'cache-control': 'no-store',
            },
        },
    )
}

const LOGIN_FORM = `<h1>${BRAND}</h1><form method="post" action="/login"><label>Token <input type="password" name="token" autocomplete="current-password" autofocus required></label> <button type="submit">Log in</button></form>`

const LOCKED_PAGE =
    '<h1>Locked</h1><p>This page is locked. <a href="/login">Log in</a> with the token first.</p>'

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

function loginOriginOk(request: Request): boolean {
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
                'set-cookie': `${COOKIE}=${id}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${SESSION_MS / 1000}${secure ? '; Secure' : ''}`,
                'cache-control': 'no-store',
            },
        })
    }

    function useLink(request: Request, url: URL): Response {
        const nonce = url.pathname.slice('/login/'.length)
        if (request.method !== 'GET' || !links.delete(nonce))
            return html(
                '<p>This login link was used already or is not valid. <a href="/login">Log in with the token</a>.</p>',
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
        const id = cookieOf(request, COOKIE)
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
            return html(LOGIN_FORM)
        if (request.method !== 'POST')
            return new Response('Method not allowed', { status: 405 })
        if (!loginOriginOk(request))
            return new Response('Forbidden', { status: 403 })
        const now = env.ctx.now().getTime()
        attempts = attempts.filter((at) => at > now - LOGIN_WINDOW_MS)
        if (attempts.length >= LOGIN_ATTEMPTS) {
            const wait = Math.ceil(
                ((attempts[0] as number) + LOGIN_WINDOW_MS - now) / 1000,
            )
            return new Response('Too many attempts. Try again later.', {
                status: 429,
                headers: { 'retry-after': String(Math.max(1, wait)) },
            })
        }
        attempts.push(now)
        if (!equal(await givenToken(request), token))
            return html(
                '<p>Wrong token. <a href="/login">Try again</a>.</p>',
                401,
            )
        sessions.prune(now)
        return open(request, url, now)
    }

    return { valid, bearer, login, issueLink, useLink }
}

async function readBody(
    request: Request,
): Promise<{ reason?: string; for?: string }> {
    const text = await request.text()
    if (!text) return {}
    let parsed: unknown
    try {
        parsed = JSON.parse(text)
    } catch {
        throw new UsageError('the body must be JSON')
    }
    const body = parsed as { reason?: unknown; for?: unknown } | null
    const lapse = body?.for
    if (lapse !== undefined && lapse !== null && typeof lapse !== 'string')
        throw new UsageError('for must be text such as 90d')
    const reason = body?.reason
    if (reason !== undefined && reason !== null && typeof reason !== 'string')
        throw new UsageError('reason must be text')
    const trimmed = (reason ?? '').trim()
    if (trimmed.length > 500)
        throw new UsageError('reason is 500 characters at most')
    return {
        ...(trimmed ? { reason: trimmed } : {}),
        ...(lapse ? { for: lapse } : {}),
    }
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
    const { db, ctx } = env
    const parts = url.pathname.split('/').filter(Boolean).slice(1)
    const query = url.searchParams

    if (request.method === 'GET') {
        const answer = await productApi(env, request, url, parts)
        if (answer) return answer
    }

    if (request.method === 'GET') {
        if (parts[0] === 'status' && parts.length === 1)
            return json(await getStatus(env))
        if (parts[0] === 'inbox' && parts.length === 1)
            return json(await getInbox(env))
        if (parts[0] === 'apps' && parts.length === 1)
            return json({ apps: await listAppSummaries(env) })
        if (parts[0] === 'apps' && parts.length === 2)
            return json({
                app: await getAppDetail(
                    env,
                    decodeURIComponent(parts[1] as string),
                ),
            })
        if (parts[0] === 'findings' && parts.length === 1) {
            const filters: FindingFilters = {}
            if (query.get('app')) filters.app = query.get('app') as string
            if (query.get('state'))
                filters.state = query.get('state') as FindingFilters['state']
            if (query.get('watcher'))
                filters.watcher = query.get(
                    'watcher',
                ) as FindingFilters['watcher']
            if (query.get('severity'))
                filters.severity = query.get(
                    'severity',
                ) as FindingFilters['severity']
            return json({ findings: listFindings(db, filters) })
        }
        if (parts[0] === 'findings' && parts.length === 2)
            return json({
                finding: getFindingDetail(
                    db,
                    resolveFindingId(db, parts[1] as string).id,
                ),
            })
        if (
            parts[0] === 'findings'
            && parts.length === 3
            && parts[2] === 'diff'
        )
            return json(
                await getFindingDiff(
                    env,
                    resolveFindingId(db, parts[1] as string).id,
                ),
            )
        if (parts[0] === 'health' && parts.length === 1)
            return json(
                await runDoctor({
                    db,
                    ctx,
                    home: env.home,
                    configDir: env.configDir,
                    env: process.env,
                }),
            )
        if (parts[0] === 'events' && parts.length === 1)
            return json(
                listEventsPage(db, {
                    app: query.get('app') ?? undefined,
                    finding: query.get('finding') ?? undefined,
                    actor: query.get('actor') ?? undefined,
                    before:
                        query.get('before') ?
                            Number(query.get('before'))
                        :   undefined,
                    limit:
                        query.get('limit') ?
                            Number(query.get('limit'))
                        :   undefined,
                }),
            )
        return json({ error: 'not found' }, 404)
    }

    if (request.method === 'POST') {
        // A host that calls with the token is no browser, so no page can forge it.
        if (
            !hasToken
            && (request.headers.get('x-maintain') !== '1'
                || !sameOrigin(request))
        )
            return json(
                {
                    error: 'forbidden: a same-origin request with the x-maintain header is required',
                },
                403,
            )
        const answer = await productApi(env, request, url, parts)
        if (answer) return answer
        const now = ctx.now()
        if (parts[0] === 'findings' && parts.length === 3) {
            const finding = resolveFindingId(db, parts[1] as string)
            const action = parts[2] as string
            const { reason, for: lapse } = await readBody(request)
            if (action === 'dismiss') {
                const until = expiryFrom(lapse, now)
                transition(db, finding.id, 'dismissed', {
                    actor: 'user',
                    now,
                    reason,
                    ...(until ? { until } : {}),
                })
            } else if (action === 'reopen')
                transition(db, finding.id, 'open', { actor: 'user', now })
            else if (action === 'cancel-intent') {
                if (!finding.intent)
                    throw new TransitionError(
                        'nothing is pending on this finding',
                    )
                setIntent(db, finding.id, null, { actor: 'user', now })
            } else if (INTENTS.includes(action as Intent)) {
                setIntent(db, finding.id, action as Intent, {
                    actor: 'user',
                    now,
                    reason,
                })
                const outcome = await actNow(env, finding.id)
                return json({
                    finding: getFindingDetail(db, finding.id),
                    outcome,
                })
            } else return json({ error: 'not found' }, 404)
            return json({
                finding: getFindingDetail(db, finding.id),
                outcome: { ran: false, status: 'done', reason: null },
            })
        }
        if (parts[0] === 'apps' && parts.length === 3 && parts[2] === 'mode') {
            const app = requireApp(db, decodeURIComponent(parts[1] as string))
            const body = ((await request.json().catch(() => ({}))) ?? {}) as {
                mode?: unknown
            }
            if (!MODES.includes(body.mode as Mode))
                return json(
                    { error: `mode must be one of ${MODES.join(', ')}` },
                    400,
                )
            setMode(db, ctx, app, body.mode as Mode)
            return json({ app: await getAppDetail(env, app.id) })
        }
        if (parts[0] === 'apps' && parts.length === 3 && parts[2] === 'tier') {
            const app = requireApp(db, decodeURIComponent(parts[1] as string))
            const body = (await request.json().catch(() => ({}))) as {
                tier?: unknown
            }
            if (!TIERS.includes(body.tier as Tier))
                return json(
                    { error: `tier must be one of ${TIERS.join(', ')}` },
                    400,
                )
            setTier(db, ctx, app, body.tier as Tier)
            return json({ app: await getAppDetail(env, app.id) })
        }
        if (
            parts[0] === 'apps'
            && parts.length === 3
            && (parts[2] === 'pause' || parts[2] === 'resume')
        ) {
            const app = requireApp(db, decodeURIComponent(parts[1] as string))
            setPaused(db, ctx, app, parts[2] === 'pause')
            return json({ app: await getAppDetail(env, app.id) })
        }
        if (
            parts.length === 1
            && (parts[0] === 'pause' || parts[0] === 'resume')
        ) {
            setGlobalPause(db, parts[0] === 'pause', now)
            return json({ paused: parts[0] === 'pause' })
        }
    }
    return json({ error: 'not found' }, 404)
}

const TYPES: Record<string, string> = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.svg': 'image/svg+xml',
    '.json': 'application/json',
    '.ico': 'image/x-icon',
    '.png': 'image/png',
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
    const path =
        target.startsWith(root + sep) && isFile(target) ?
            target
        :   join(uiDir, 'index.html')
    return new Response(Bun.file(path), {
        headers: {
            'content-type': TYPES[extname(path)] ?? 'application/octet-stream',
        },
    })
}

const LONG = /\/(live|add|start|export)$/

export function startServer(options: ServerOptions): Bun.Server<undefined> {
    requireTokenFor(options.host, options.token ?? null)
    const gate = options.token ? createGate(options.token, options.env) : null
    if (gate) options.onLink?.(gate.issueLink())
    async function handle(request: Request): Promise<Response> {
        const url = new URL(request.url)
        try {
            if (url.pathname === '/healthz') {
                options.env.db.query('SELECT 1').get()
                return json({ ok: true })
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
                    :   html(LOCKED_PAGE, 401)
            if (url.pathname === '/api' || url.pathname.startsWith('/api/')) {
                if (!hostIsAllowed(request, options.host))
                    return json(
                        { error: 'forbidden: unexpected Host header' },
                        403,
                    )
                return await api(
                    request,
                    url,
                    options.env,
                    gate?.bearer(request) ?? false,
                )
            }
            if (request.method !== 'GET' && request.method !== 'HEAD')
                return new Response('Method not allowed', { status: 405 })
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
            return json({ error: 'internal error' }, 500)
        }
    }

    return Bun.serve({
        port: options.port,
        hostname: options.host,
        async fetch(request, server) {
            // Live feeds stay open, and copying an app can take minutes.
            if (LONG.test(new URL(request.url).pathname))
                server.timeout(request, 0)
            return secured(await handle(request))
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
