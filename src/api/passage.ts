import type { ServerWebSocket } from 'bun'
import type { Ctx } from '../core/ctx.ts'
import type { Door } from '../fix/trial.ts'

export type Passage = {
    fetch: Ctx['fetch']
    door: Door
    // Where the browser sees the app, as in `https://name.trial.example.net`.
    origin: string
    cookie: string
    // The app holds the owner's settings, so its pages may send nothing elsewhere.
    closed: boolean
    signal: AbortSignal
}

const TOOL_COOKIES = ['maintain_session', 'maintain_dry_session']

const HOP =
    /^(connection|keep-alive|proxy-.*|te|trailer|transfer-encoding|upgrade)$/
const TOLD_BY_PROXY = /^(forwarded|x-forwarded-.*|x-real-ip|via|cdn-.*|cf-.*)$/
const NOT_PASSED_BACK =
    /^(alt-svc|cache-control|clear-site-data|expires|pragma|referrer-policy|set-cookie|strict-transport-security|x-robots-tag)$/
const REPORTS = [
    'content-security-policy-report-only',
    'nel',
    'report-to',
    'reporting-endpoints',
]
const TEXT = /^(text\/|application\/(.*\+)?(json|javascript|xml)|image\/svg)/

const nameOf = (cookie: string): string =>
    cookie.slice(0, cookie.search(/=|$/)).trim()

const isOurs = (cookie: string, passage: Passage): boolean =>
    [...TOOL_COOKIES, passage.cookie].includes(nameOf(cookie))

function headersIn(request: Request, passage: Passage): Headers {
    const { door, origin } = passage
    const own = `http://localhost:${door.port}`
    const headers = new Headers()
    for (const [name, value] of request.headers) {
        if (HOP.test(name) || TOLD_BY_PROXY.test(name)) continue
        headers.append(
            name,
            name === 'origin' || name === 'referer' ?
                value.replace(origin, own)
            :   value,
        )
    }
    headers.set('host', `localhost:${door.port}`)
    headers.set('accept-encoding', 'identity')
    const kept = (request.headers.get('cookie') ?? '')
        .split(';')
        .filter((cookie) => cookie.trim() && !isOurs(cookie, passage))
    if (kept.length > 0) headers.set('cookie', kept.join(';').trim())
    else headers.delete('cookie')
    return headers
}

const HOSTS = ['localhost', '127.0.0.1', '0.0.0.0', '[::1]']
const SCHEMES = ['http:', 'https:', 'ws:', 'wss:', '']

// Turns the address the app thinks it has into the one the browser knows.
export function readdress({ door, origin, signal }: Passage) {
    const { host, protocol } = new URL(origin)
    const own = HOSTS.map((name) => `${name}:${door.port}`)
    const found = new RegExp(
        `(https?:|wss?:)?(\\\\?/\\\\?/)(?:${own.map((name) => name.replace(/[.[\]]/g, '\\$&')).join('|')})(?!\\d)`,
        'gi',
    )
    const whole = SCHEMES.flatMap((scheme) =>
        ['//', '\\/\\/'].flatMap((slashes) =>
            own.map((name) => scheme + slashes + name),
        ),
    )
    const longest = Math.max(...whole.map(({ length }) => length))
    const secure = protocol === 'https:' ? 's' : ''
    const text = (given: string): string =>
        given.replace(found, (_, scheme: string | undefined, slashes) => {
            const now =
                !scheme ? ''
                : /^ws/i.test(scheme) ? `ws${secure}:`
                : protocol
            return now + slashes + host
        })
    // Where an address may have been cut by the end of a piece.
    const cutAt = (given: string): number => {
        for (
            let at = Math.max(0, given.length - longest);
            at < given.length;
            at++
        ) {
            const rest = given.slice(at).toLowerCase()
            if (whole.some((address) => address.startsWith(rest))) return at
        }
        return given.length
    }
    const stream = (body: ReadableStream<Uint8Array>): ReadableStream => {
        const reader = body.getReader()
        let held = ''
        return new ReadableStream({
            async pull(out) {
                for (;;) {
                    const { done, value } = await reader
                        .read()
                        .catch((error: unknown) => {
                            if (!signal.aborted) throw error
                            return { done: true, value: undefined }
                        })
                    if (value) held += Buffer.from(value).toString('latin1')
                    const at = done ? held.length : cutAt(held)
                    const said = text(held.slice(0, at))
                    held = held.slice(at)
                    if (said) out.enqueue(Buffer.from(said, 'latin1'))
                    if (done) return out.close()
                    if (said) return
                }
            },
            cancel: () => reader.cancel(),
        })
    }
    return { text, stream }
}

const leadsOut = (value: string, origin: string): boolean =>
    /\\|\/\/|[a-z]:/i.test(
        value
            .split(origin)
            .map((rest, at) =>
                at && !/^([/?#>;,\s"']|$)/.test(rest) ? '//' : rest,
            )
            .join(''),
    )

function answered(response: Response, passage: Passage): Response {
    const { text, stream } = readdress(passage)
    const headers = new Headers()
    for (const [name, value] of response.headers)
        if (!HOP.test(name) && !NOT_PASSED_BACK.test(name))
            headers.append(name, text(value))
    const leads = headers.get('location')
    if (
        passage.closed
        && response.status >= 300
        && response.status < 400
        && leads
        && new URL(leads, passage.origin).origin !== passage.origin
    ) {
        void response.body?.cancel()
        return new Response(
            'This leads to another site, which cannot be opened from an app being tried.',
            { status: 502, headers: { 'cache-control': 'no-store' } },
        )
    }
    for (const cookie of response.headers.getSetCookie())
        if (!isOurs(cookie, passage))
            headers.append(
                'set-cookie',
                cookie.replace(/;\s*domain=[^;]*/gi, ''),
            )
    headers.set('cache-control', 'no-store')
    headers.set('referrer-policy', 'same-origin')
    headers.set('x-robots-tag', 'noindex, nofollow')
    if (passage.closed) {
        for (const name of REPORTS) headers.delete(name)
        for (const name of ['link', 'refresh'])
            if (leadsOut(headers.get(name) ?? '', passage.origin))
                headers.delete(name)
        const own = headers.get('content-security-policy')
        if (own)
            headers.set(
                'content-security-policy',
                own.replace(/\breport-(uri|to)\b[^;,]*/gi, ''),
            )
        const { host, protocol } = new URL(passage.origin)
        const socket = protocol === 'https:' ? 'wss:' : 'ws:'
        headers.append(
            'content-security-policy',
            `default-src 'self' 'unsafe-inline' 'unsafe-eval' data: blob:; connect-src 'self' ${socket}//${host} data: blob:; form-action 'self'; base-uri 'self'`,
        )
    }
    const readable =
        response.body !== null
        && response.status !== 206
        && !response.headers.get('content-encoding')
        && TEXT.test(response.headers.get('content-type') ?? '')
    if (readable) headers.delete('content-length')
    return new Response(
        readable && response.body ? stream(response.body) : response.body,
        { status: response.status, headers },
    )
}

const pathOf = (request: Request): string => {
    const { pathname, search } = new URL(request.url)
    return pathname + search
}

export async function pass(
    request: Request,
    passage: Passage,
): Promise<Response | null> {
    try {
        return answered(
            await passage.fetch(
                `http://localhost:${passage.door.port}${pathOf(request)}`,
                {
                    method: request.method,
                    headers: headersIn(request, passage),
                    body: request.body,
                    unix: passage.door.unix,
                    redirect: 'manual',
                    decompress: false,
                    keepalive: false,
                    signal: AbortSignal.any([request.signal, passage.signal]),
                },
            ),
            passage,
        )
    } catch {
        return null
    }
}

const MOST_WAITING = 16 * 1024 * 1024

type Said = string | ArrayBuffer

export type Line = {
    app: WebSocket
    page: ServerWebSocket<Line> | null
    early: Said[]
    over: { code: number; reason: string } | null
}

const closing = (code: number): number =>
    code === 1000 || (code >= 3000 && code < 5000) ? code : 1000

export async function openLine(
    request: Request,
    passage: Passage,
): Promise<Line | null> {
    const headers = [...headersIn(request, passage)].filter(
        ([name]) => !name.startsWith('sec-websocket-'),
    )
    const asked = request.headers.get('sec-websocket-protocol')
    // The types are the browser's, whose sockets take no headers.
    const app = new WebSocket(
        `ws+unix://${passage.door.unix}:${pathOf(request)}`,
        {
            headers: Object.fromEntries(headers),
            ...(asked ? { protocols: asked.split(/\s*,\s*/) } : {}),
        } as unknown as string[],
    )
    app.binaryType = 'arraybuffer'
    const line: Line = { app, page: null, early: [], over: null }
    const end = (code: number, reason: string): void => {
        line.over = { code: closing(code), reason }
        line.page?.close(line.over.code, reason)
    }
    app.addEventListener('message', ({ data }: MessageEvent<Said>) => {
        if (line.page) line.page.send(data)
        else line.early.push(data)
    })
    passage.signal.addEventListener('abort', () => app.close(), { once: true })
    return new Promise((resolve) => {
        app.addEventListener('open', () => resolve(line))
        app.addEventListener('close', ({ code, reason }) => {
            end(code, reason)
            resolve(null)
        })
        app.addEventListener('error', () => resolve(null))
    })
}

export const lines = {
    backpressureLimit: MOST_WAITING,
    closeOnBackpressureLimit: true,
    open(page: ServerWebSocket<Line>) {
        const line = page.data
        for (const said of line.early) page.send(said)
        line.early = []
        if (line.over) page.close(line.over.code, line.over.reason)
        else line.page = page
    },
    message({ data: { app } }: ServerWebSocket<Line>, said: string | Buffer) {
        if (app.bufferedAmount > MOST_WAITING) app.close()
        else app.send(said as string | Uint8Array<ArrayBuffer>)
    },
    close(page: ServerWebSocket<Line>, code: number, reason: string) {
        page.data.page = null
        page.data.app.close(closing(code), reason)
    },
}
