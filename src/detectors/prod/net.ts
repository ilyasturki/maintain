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

function numberPart(part: string): number | null {
    if (/^0x[0-9a-f]*$/i.test(part)) return part.length > 2 ? Number(part) : 0
    if (/^0[0-7]*$/.test(part)) return part === '0' ? 0 : parseInt(part, 8)
    if (/^[1-9]\d*$/.test(part)) return Number(part)
    return null
}

function parseV4(name: string): number[] | null {
    const parts = name.split('.')
    if (parts.length > 4) return null
    const values = parts.map(numberPart)
    if (values.some((v) => v === null || !Number.isFinite(v))) return null
    const nums = values as number[]
    const last = nums.pop() as number
    if (nums.some((v) => v > 255)) return null
    const room = 5 - parts.length
    if (last >= 256 ** room) return null
    const bytes = [...nums]
    for (let i = room - 1; i >= 0; i--)
        bytes.push(Math.floor(last / 256 ** i) % 256)
    return bytes
}

const hex = (a: number, b: number): string => ((a << 8) | b).toString(16)

const groupsOf = (half: string): string[] =>
    half === '' ? [] : half.split(':')

const bytesOf = (hi: number, lo: number): number[] => [
    hi >> 8,
    hi & 255,
    lo >> 8,
    lo & 255,
]

function parseV6(name: string): number[] | null {
    let address = name.replace(/%.*$/, '')
    const tail = /(\d+\.\d+\.\d+\.\d+)$/.exec(address)
    if (tail) {
        const v4 = parseV4(tail[1] as string)
        if (!v4) return null
        address = `${address.slice(0, tail.index)}${hex(v4[0] as number, v4[1] as number)}:${hex(v4[2] as number, v4[3] as number)}`
    }
    const halves = address.split('::')
    if (halves.length > 2) return null
    const head = groupsOf(halves[0] as string)
    const rest = halves.length === 2 ? groupsOf(halves[1] as string) : []
    const missing = 8 - head.length - rest.length
    if (halves.length === 1 ? missing !== 0 : missing < 1) return null
    const all = [
        ...head,
        ...Array(halves.length === 2 ? missing : 0).fill('0'),
        ...rest,
    ]
    const out = all.map((g) =>
        /^[0-9a-f]{1,4}$/i.test(g) ? parseInt(g, 16) : NaN,
    )
    return out.length === 8 && out.every((g) => !Number.isNaN(g)) ? out : null
}

function privateV4([a, b, c, d]: number[]): boolean {
    return (
        a === 0
        || a === 10
        || a === 127
        || a! >= 224
        || (a === 169 && b === 254)
        || (a === 172 && b! >= 16 && b! <= 31)
        || (a === 192 && b === 168)
        || (a === 192 && b === 0 && c === 0)
        || (a === 100 && b! >= 64 && b! <= 127)
        || (a === 198 && (b === 18 || b === 19))
        // Azure answers its own machines there, with their certificates.
        || (a === 168 && b === 63 && c === 129 && d === 16)
    )
}

function privateV6(g: number[]): boolean {
    const zeros = (to: number): boolean => g.slice(0, to).every((x) => x === 0)
    if (zeros(5) && (g[5] === 0xffff || g[5] === 0))
        return privateV4(bytesOf(g[6] as number, g[7] as number))
    if (g[0] === 0x64 && g[1] === 0xff9b && g.slice(2, 6).every((x) => x === 0))
        return privateV4(bytesOf(g[6] as number, g[7] as number))
    if (g[0] === 0x2002)
        return privateV4(bytesOf(g[1] as number, g[2] as number))
    const first = g[0] as number
    // Outside 2000::/3 nothing is public; Teredo hides an IPv4 address in its own way.
    return (first & 0xe000) !== 0x2000 || (first === 0x2001 && g[1] === 0)
}

export function isPrivateHost(host: string): boolean {
    const name = host
        .toLowerCase()
        .replace(/^\[|\]$/g, '')
        .replace(/\.$/, '')
    if (name.includes(':')) {
        const groups = parseV6(name)
        return groups === null || privateV6(groups)
    }
    if (/^[0-9a-fx.]+$/i.test(name) && /^(0x|\d)/i.test(name)) {
        const bytes = parseV4(name)
        if (bytes) return privateV4(bytes)
        if (/^[\d.]+$/.test(name) || /^0x[0-9a-f.x]*$/i.test(name)) return true
    }
    if (name === 'localhost' || name.endsWith('.localhost')) return true
    if (name.endsWith('.local') || name.endsWith('.internal')) return true
    return !name.includes('.')
}

export async function resolvesPrivate(
    ctx: Ctx,
    host: string,
): Promise<boolean> {
    if (!ctx.resolve || /^[\d.]+$/.test(host) || host.includes(':'))
        return false
    try {
        return (await ctx.resolve(host)).some(isPrivateHost)
    } catch {
        return false
    }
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
        fromPage?: boolean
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
    const configuredPrivate = isPrivateHost(options.configuredHost)
    try {
        for (let hop = 0; ; hop++) {
            if (
                !configuredPrivate
                && (await resolvesPrivate(ctx, current.hostname))
            ) {
                reply.failure = {
                    kind: 'blocked',
                    text: `${current.hostname} points to a private address`,
                }
                break
            }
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
                // A page-known address may be a stranger's: moving away is an answer.
                if (
                    options.fromPage
                    && strip(next.hostname) !== strip(options.configuredHost)
                )
                    break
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
