import { isPublic } from '../fix/outside.ts'
import { join } from 'node:path'
import type { Ctx } from '../core/ctx.ts'
import type { ProdApp, ProdVersion } from '../core/prod-config.ts'
import { type App, remoteHomepage } from '../core/registry.ts'
import { isLocalHost } from '../core/prod-config.ts'
import { dotted } from '../detectors/prod/snapshot.ts'

export const VERSION_PATHS = [
    '/api/version',
    '/version',
    '/version.json',
    '/healthz',
]

const COMMIT_KEYS = [
    'sha',
    'rev',
    'commit',
    'commit_sha',
    'commitSha',
    'git_sha',
    'gitSha',
    'revision',
    'git',
]
const COMMIT = /^[0-9a-f]{7,40}$/i

export function normaliseOrigin(input: string, strict = false): string | null {
    const trimmed = input.trim()
    if (!trimmed || /\s/.test(trimmed)) return null
    const withScheme =
        /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed
        : /^(localhost|127\.0\.0\.1|\[::1\])(:|\/|$)/i.test(trimmed) ?
            `http://${trimmed}`
        :   `https://${trimmed}`
    try {
        const url = new URL(withScheme)
        const local = url.protocol === 'http:' && isLocalHost(url.hostname)
        if (url.protocol !== 'https:' && !local) return null
        if (strict && (url.pathname !== '/' || url.search || url.hash))
            return null
        if (!url.hostname.includes('.') && !isLocalHost(url.hostname))
            return null
        return url.origin
    } catch {
        return null
    }
}

// Guessed from the app: proposed only when anyone could visit it.
async function guessed(ctx: Ctx, raw: string): Promise<string | null> {
    const origin = normaliseOrigin(raw)
    return origin && (await isPublic(ctx, origin)) ? origin : null
}

export async function homepageOf(ctx: Ctx, app: App): Promise<string | null> {
    const raw = await ctx.readFile(join(app.path, 'package.json'))
    if (raw !== null)
        try {
            const homepage = (JSON.parse(raw) as { homepage?: unknown })
                .homepage
            const found =
                typeof homepage === 'string' ?
                    await guessed(ctx, homepage)
                :   null
            if (found) return found
        } catch {}
    if (app.remote) {
        const homepage = await remoteHomepage(ctx, app.remote)
        if (homepage) return guessed(ctx, homepage)
    }
    return null
}

export async function findVersionEndpoint(
    ctx: Ctx,
    origin: string,
): Promise<ProdVersion | null> {
    for (const path of VERSION_PATHS) {
        let body: unknown
        try {
            const response = await ctx.fetch(`${origin}${path}`, {
                headers: { accept: 'application/json' },
                signal: AbortSignal.timeout(8000),
                redirect: 'manual',
            })
            if (response.status !== 200) continue
            body = JSON.parse((await response.text()).slice(0, 100_000))
        } catch {
            continue
        }
        for (const key of COMMIT_KEYS) {
            const value = dotted(body, key)
            if (value && COMMIT.test(value) && !/^\d+$/.test(value))
                return { path, key, compare: 'sha' }
        }
        const version = dotted(body, 'version')
        if (version)
            return {
                path,
                key: 'version',
                compare:
                    COMMIT.test(version) && !/^\d+$/.test(version) ?
                        'sha'
                    :   'package',
            }
    }
    return null
}

export type Proposal = {
    app: string
    url: string
    version: ProdVersion | null
}

export async function propose(
    ctx: Ctx,
    app: App,
    url: string,
): Promise<Proposal> {
    return { app: app.id, url, version: await findVersionEndpoint(ctx, url) }
}

export function proposalConfig(proposal: Proposal): Partial<ProdApp> {
    const config: Partial<ProdApp> = { urls: [proposal.url] }
    if (proposal.version) config.version = proposal.version
    return config
}

export function describeProposal(proposal: Proposal): string {
    const version =
        proposal.version ?
            `, version at ${proposal.version.path} (${proposal.version.key}, compared as ${proposal.version.compare === 'sha' ? 'commit' : 'package version'})`
        :   ', no version endpoint found'
    return `${proposal.url}${version}`
}
