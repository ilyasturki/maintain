import type { Ctx } from '../../core/ctx.ts'
import type { ProdConfig } from '../../core/prod-config.ts'
import type { App } from '../../core/registry.ts'
import pkg from '../../../package.json' with { type: 'json' }
import { type Reply, request, text } from './net.ts'

export type Page = { origin: string; host: string; path: string; reply: Reply }

export type Snapshot = {
    at: number
    pages: Page[]
    version: { reply: Reply; value: string | null } | null
}

const TTL_MS = 15_000

const memo = new WeakMap<
    Ctx,
    Map<string, { at: number; promise: Promise<Snapshot> }>
>()

export function keyOf(origin: string, path: string): string {
    return `${origin}${path}`
}

export function dotted(value: unknown, key: string): string | null {
    let current = value
    for (const part of key.split('.')) {
        if (current === null || typeof current !== 'object') return null
        current = (current as Record<string, unknown>)[part]
    }
    return typeof current === 'string' || typeof current === 'number' ?
            String(current)
        :   null
}

async function take(ctx: Ctx, config: ProdConfig): Promise<Snapshot> {
    const pages: Page[] = []
    for (const origin of config.urls) {
        const host = new URL(origin).hostname
        pages.push(
            ...(await Promise.all(
                config.paths.map(async (path) => ({
                    origin,
                    host,
                    path,
                    reply: await request(ctx, `${origin}${path}`, {
                        version: pkg.version,
                        configuredHost: host,
                    }),
                })),
            )),
        )
    }
    let version: Snapshot['version'] = null
    if (config.version) {
        const origin = config.urls[0] as string
        const reply = await request(ctx, `${origin}${config.version.path}`, {
            version: pkg.version,
            configuredHost: new URL(origin).hostname,
        })
        let value: string | null = null
        if (!reply.failure) {
            try {
                value = dotted(JSON.parse(text(reply)), config.version.key)
            } catch {
                value = null
            }
        }
        version = { reply, value }
    }
    return { at: ctx.now().getTime(), pages, version }
}

export function snapshotOf(
    ctx: Ctx,
    app: App,
    config: ProdConfig,
): Promise<Snapshot> {
    let perApp = memo.get(ctx)
    if (!perApp) memo.set(ctx, (perApp = new Map()))
    const key = `${app.id}:${config.hash}`
    const known = perApp.get(key)
    const now = ctx.now().getTime()
    if (known && now - known.at < TTL_MS) return known.promise
    const promise = take(ctx, config)
    perApp.set(key, { at: now, promise })
    return promise
}

export function isHtml(reply: Reply): boolean {
    return reply.status === 200 && /html/.test(reply.contentType ?? 'html')
}
