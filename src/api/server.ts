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
import { requireApp, setPaused } from '../core/registry.ts'
import { INTENTS, type Intent } from '../core/types.ts'
import {
    type QueryEnv,
    getAppDetail,
    getFindingDetail,
    getStatus,
    listAppSummaries,
    listEvents,
    listFindings,
} from './queries.ts'
import type { FindingFilters } from './types.ts'

export type ServerOptions = {
    env: QueryEnv
    port: number
    host: string
    uiDir: string | null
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
                    env: process.env,
                }),
            )
        if (parts[0] === 'events' && parts.length === 1)
            return json({
                events: listEvents(db, {
                    app: query.get('app') ?? undefined,
                    finding: query.get('finding') ?? undefined,
                    limit:
                        query.get('limit') ?
                            Number(query.get('limit'))
                        :   undefined,
                }),
            })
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
            if (action === 'dismiss')
                transition(db, finding.id, 'dismissed', { actor: 'user', now })
            else if (action === 'reopen')
                transition(db, finding.id, 'open', { actor: 'user', now })
            else if (INTENTS.includes(action as Intent))
                setIntent(db, finding.id, action as Intent, {
                    actor: 'user',
                    now,
                })
            else return json({ error: 'not found' }, 404)
            return json({ finding: getFindingDetail(db, finding.id) })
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
    return Bun.serve({
        port: options.port,
        hostname: options.host,
        async fetch(request) {
            const url = new URL(request.url)
            try {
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
