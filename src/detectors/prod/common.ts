import type { Ctx } from '../../core/ctx.ts'
import type { Detector } from '../../core/detector.ts'
import { ConfigError } from '../../core/errors.ts'
import type { RawFinding } from '../../core/finding.ts'
import { resolvePolicy } from '../../core/policy.ts'
import { type ProdConfig, loadProdConfig } from '../../core/prod-config.ts'
import type { App } from '../../core/registry.ts'
import { publicFetch } from '../../fix/outside.ts'
import type { Json, Severity, Tier } from '../../core/types.ts'
import { slow } from './state.ts'

export type Input = { app: App; ctx: Ctx; config: ProdConfig; tier: Tier }

export type Check = (input: Input) => Promise<RawFinding[]>

export function label(origin: string, path = '/'): string {
    const host = new URL(origin).host
    return path === '/' ? host : `${host}${path}`
}

export function finding(
    kind: string,
    subject: string,
    severity: Severity,
    title: string,
    detail: string,
    evidence: Json,
): RawFinding {
    return { kind, subject, severity, title, detail, evidence, fix: 'none' }
}

export function plural(n: number, one: string, many = `${one}s`): string {
    return `${n} ${n === 1 ? one : many}`
}

export function span(hours: number): string {
    const days = Math.floor(hours / 24)
    if (hours < 48) return plural(Math.max(1, Math.floor(hours)), 'hour')
    return plural(days, 'day')
}

export async function inputFor(app: App, ctx: Ctx): Promise<Input | null> {
    const config = await loadProdConfig(ctx, app, ctx.configDir)
    if (!config) return null
    let tier = app.tier
    if (ctx.configDir)
        try {
            tier = (await resolvePolicy(ctx, app, ctx.configDir)).tier
        } catch (error) {
            if (!(error instanceof ConfigError)) throw error
        }
    return { app, ctx: dialling(ctx, config), config, tier }
}

// One per context, so that the detectors of a tick share one visit of the site.
const checked = new WeakMap<Ctx, Ctx>()

// An address nobody may have typed is only dialled where it was checked.
export function dialling(ctx: Ctx, config: ProdConfig): Ctx {
    if (!config.fromPage) return ctx
    let pinned = checked.get(ctx)
    if (!pinned) {
        const outside = publicFetch(ctx)
        const probe = new URL(config.networkProbe).href
        pinned = {
            ...ctx,
            // The probe is the host's own choice, private or not.
            fetch: (input, init) =>
                new URL(String(input)).href === probe ?
                    ctx.fetch(input, init)
                :   outside(String(input), init),
        }
        checked.set(ctx, pinned)
    }
    return pinned
}

export async function isWatched(app: App, ctx: Ctx): Promise<boolean> {
    try {
        return (await loadProdConfig(ctx, app, ctx.configDir)) !== null
    } catch (error) {
        if (error instanceof ConfigError) return true
        throw error
    }
}

export function prodDetector(
    id: string,
    title: string,
    check: Check,
    options: { slow?: boolean } = {},
): Detector {
    return {
        id,
        watcher: 'prod',
        title,
        applies: () => true,
        active: isWatched,
        async run(app, ctx) {
            const input = await inputFor(app, ctx)
            if (!input) return []
            if (!options.slow) return check(input)
            return slow(
                ctx,
                app.id,
                id.replace('/', '-'),
                input.config.hash,
                () => check(input),
            )
        },
    }
}
