import type { Ctx } from '../../core/ctx.ts'
import { isLocalHost } from '../../core/prod-config.ts'

export const TIMEOUT_MS = 10_000
export const MAX_REDIRECTS = 3
const MAX_BODY = 1_000_000

export type FailureKind =
    | 'dns'
    | 'timeout'
    | 'connect'
    | 'tls'
    | 'status'
    | 'cloudflare'
    | 'redirect'
    | 'off-domain'
    | 'blocked'

export type Failure = { kind: FailureKind; text: string }

export type Reply = {
    href: string
    finalUrl: string
    status: number | null
    failure: Failure | null
    ms: number
    contentType: string | null
    headers: Record<string, string>
    bytes: Uint8Array
}

const CLOUDFLARE: Record<number, string> = {
    520: 'the server sent an unexpected reply',
    521: 'the server refused the connection',
    522: 'the connection to the server timed out',
    523: 'the server cannot be reached',
    524: 'the server took too long to answer',
    525: 'the secure handshake with the server failed',
    526: 'the server certificate is not valid',
    527: 'the connection to the server broke',
    530: 'the site could not be reached',
}

export function userAgent(version: string): string {
    return `maintain/${version}`
}

export function isPrivateHost(host: string): boolean {
    const name = host.toLowerCase().replace(/^\[|\]$/g, '')
    if (name === 'localhost' || name.endsWith('.localhost')) return true
    if (name.endsWith('.local') || name.endsWith('.internal')) return true
    if (!name.includes('.') && !name.includes(':')) return true
    const v4 = /^(?:::ffff:)?(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(name)
    if (v4) {
        const [a, b] = [Number(v4[1]), Number(v4[2])]
        return (
            a === 0
            || a === 10
            || a === 127
            || (a === 169 && b === 254)
            || (a === 172 && b >= 16 && b <= 31)
            || (a === 192 && b === 168)
            || (a === 100 && b >= 64 && b <= 127)
        )
    }
    if (name.includes(':'))
        return (
            name === '::1'
            || name === '::'
            || /^f[cd]/.test(name)
            || /^fe[89ab]/.test(name)
        )
    return false
}

const strip = (name: string): string => name.replace(/^www\./, '')

export function sameSite(host: string, configured: string): boolean {
    const a = strip(host.toLowerCase())
    const b = strip(configured.toLowerCase())
    return a === b || a.endsWith(`.${b}`)
}

function allowed(url: URL, configuredHost: string): Failure | null {
    const local = isLocalHost(url.hostname)
    if (url.protocol !== 'https:' && !(url.protocol === 'http:' && local))
        return {
            kind: 'blocked',
            text: `it redirects to ${url.protocol}//${url.hostname}, which is not a secure address`,
        }
    if (isPrivateHost(url.hostname) && !isPrivateHost(configuredHost))
        return {
            kind: 'blocked',
            text: `it redirects to a private address (${url.hostname})`,
        }
    return null
}

function classify(error: unknown): Failure {
    const err = error as { name?: string; code?: string; message?: string }
    const said = `${err.name ?? ''} ${err.code ?? ''} ${err.message ?? ''}`
    if (/timeout|abort/i.test(said))
        return { kind: 'timeout', text: 'no answer within 10 seconds' }
    if (/ENOTFOUND|EAI_AGAIN|getaddrinfo|dns/i.test(said))
        return { kind: 'dns', text: 'the domain name does not resolve' }
    if (/ECONNREFUSED|ConnectionRefused/i.test(said))
        return { kind: 'connect', text: 'the connection was refused' }
    if (/cert|tls|ssl|handshake|CERT_/i.test(said))
        return { kind: 'tls', text: 'the secure connection failed' }
    return {
        kind: 'connect',
        text: `the connection failed (${(err.message ?? 'unknown error').slice(0, 80)})`,
    }
}

const REACHABLE = new Set([401, 403, 429])

export function describeStatus(status: number): Failure {
    const cloudflare = CLOUDFLARE[status]
    if (cloudflare)
        return {
            kind: 'cloudflare',
            text: `Cloudflare error ${status}: ${cloudflare}`,
        }
    return { kind: 'status', text: `it answers ${status}` }
}

async function readCapped(response: Response): Promise<Uint8Array> {
    const reader = response.body?.getReader()
    if (!reader) return new Uint8Array()
    const chunks: Uint8Array[] = []
    let size = 0
    while (size < MAX_BODY) {
        const { done, value } = await reader.read()
        if (done) break
        chunks.push(value)
        size += value.length
    }
    await reader.cancel().catch(() => undefined)
    const out = new Uint8Array(Math.min(size, MAX_BODY))
    let at = 0
    for (const chunk of chunks) {
        const room = out.length - at
        if (room <= 0) break
        out.set(chunk.subarray(0, room), at)
        at += Math.min(chunk.length, room)
    }
    return out
}

export function text(reply: Reply): string {
    return new TextDecoder().decode(reply.bytes)
}

export async function request(
    ctx: Ctx,
    href: string,
    options: {
        version: string
        method?: 'GET' | 'HEAD'
        configuredHost: string
        body?: boolean
    },
): Promise<Reply> {
    const method = options.method ?? 'GET'
    const started = ctx.now().getTime()
    const reply: Reply = {
        href,
        finalUrl: href,
        status: null,
        failure: null,
        ms: 0,
        contentType: null,
        headers: {},
        bytes: new Uint8Array(),
    }
    let current = new URL(href)
    const first = allowed(current, options.configuredHost)
    if (first) {
        reply.failure = first
        return reply
    }
    try {
        for (let hop = 0; ; hop++) {
            const response = await ctx.fetch(current, {
                method,
                redirect: 'manual',
                signal: AbortSignal.timeout(TIMEOUT_MS),
                headers: { 'user-agent': userAgent(options.version) },
            })
            reply.finalUrl = current.href
            reply.status = response.status
            if (response.status >= 300 && response.status < 400) {
                const location = response.headers.get('location')
                await response.body?.cancel().catch(() => undefined)
                if (!location) {
                    reply.failure = {
                        kind: 'redirect',
                        text: `it answers ${response.status} without saying where to go`,
                    }
                    break
                }
                if (hop >= MAX_REDIRECTS) {
                    reply.failure = {
                        kind: 'redirect',
                        text: `it redirects more than ${MAX_REDIRECTS} times`,
                    }
                    break
                }
                const next = new URL(location, current)
                const refused = allowed(next, options.configuredHost)
                if (refused) {
                    reply.failure = refused
                    break
                }
                if (!sameSite(next.hostname, options.configuredHost)) {
                    reply.failure = {
                        kind: 'off-domain',
                        text: `it redirects to ${next.hostname}`,
                    }
                    break
                }
                current = next
                continue
            }
            reply.contentType =
                response.headers.get('content-type')?.toLowerCase() ?? null
            reply.headers = Object.fromEntries(response.headers.entries())
            if (method === 'GET' && options.body !== false)
                reply.bytes = await readCapped(response)
            else await response.body?.cancel().catch(() => undefined)
            if (
                (response.status >= 400 && !REACHABLE.has(response.status))
                || response.status < 200
            )
                reply.failure = describeStatus(response.status)
            break
        }
    } catch (error) {
        reply.failure = classify(error)
    }
    reply.ms = ctx.now().getTime() - started
    return reply
}
