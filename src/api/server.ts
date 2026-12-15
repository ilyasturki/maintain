import { expiryFrom } from '../core/expiry.ts'
import { timingSafeEqual } from 'node:crypto'
import { existsSync, statSync } from 'node:fs'
import { extname, join, normalize, sep } from 'node:path'
import { UsageError, UserError } from '../core/errors.ts'
import { runDoctor } from '../daemon/doctor.ts'
import {
    TransitionError,
    resolveFindingId,
    setIntent,
    transition,
} from '../core/finding.ts'
import { setGlobalPause } from '../core/meta.ts'
import { requireApp, setMode, setPaused } from '../core/registry.ts'
import { INTENTS, type Intent, MODES, type Mode } from '../core/types.ts'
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
}

export const COOKIE = 'maintain_token'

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
        if (key === name) return decodeURIComponent(rest.join('='))
    }
    return null
}

function login(request: Request, url: URL, token: string): Response {
    const given = url.searchParams.get('token') ?? ''
    if (!equal(given, token))
        return new Response('Wrong token.', { status: 401 })
    const secure = request.headers.get('x-forwarded-proto') === 'https'
    return new Response(null, {
        status: 303,
        headers: {
            location: '/',
            'set-cookie': `${COOKIE}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Strict; Max-Age=31536000${secure ? '; Secure' : ''}`,
            'cache-control': 'no-store',
        },
    })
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
): Promise<Response> {
    const { db, ctx } = env
    const parts = url.pathname.split('/').filter(Boolean).slice(1)
    const query = url.searchParams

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
        if (request.headers.get('x-maintain') !== '1' || !sameOrigin(request))
            return json(
                {
                    error: 'forbidden: a same-origin request with the x-maintain header is required',
                },
                403,
            )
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
            } else if (INTENTS.includes(action as Intent))
                setIntent(db, finding.id, action as Intent, {
                    actor: 'user',
                    now,
                    reason,
                })
            else return json({ error: 'not found' }, 404)
            return json({ finding: getFindingDetail(db, finding.id) })
        }
        if (parts[0] === 'apps' && parts.length === 3 && parts[2] === 'mode') {
            const app = requireApp(db, decodeURIComponent(parts[1] as string))
            const body = (await request.json().catch(() => ({}))) as {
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

export function startServer(options: ServerOptions): Bun.Server<undefined> {
    requireTokenFor(options.host, options.token ?? null)
    return Bun.serve({
        port: options.port,
        hostname: options.host,
        async fetch(request) {
            const url = new URL(request.url)
            try {
                const token = options.token ?? null
                if (token && url.pathname === '/login')
                    return login(request, url, token)
                if (
                    token
                    && !isLoopbackHost(options.host)
                    && !equal(cookieOf(request, COOKIE) ?? '', token)
                )
                    return url.pathname.startsWith('/api/') ?
                            json(
                                {
                                    error: 'unauthorized: open /login?token=… first',
                                },
                                401,
                            )
                        :   new Response(
                                'Locked. Open /login?token=<your token> once on this device.',
                                {
                                    status: 401,
                                    headers: { 'content-type': 'text/plain' },
                                },
                            )
                if (
                    url.pathname === '/api'
                    || url.pathname.startsWith('/api/')
                ) {
                    if (!hostIsAllowed(request, options.host))
                        return json(
                            { error: 'forbidden: unexpected Host header' },
                            403,
                        )
                    return await api(request, url, options.env)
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
                options.env.ctx.log('error', String(error))
                return json({ error: 'internal error' }, 500)
            }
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
