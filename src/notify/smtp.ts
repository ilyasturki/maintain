import type { Socket } from 'node:net'
import type { Ctx } from '../core/ctx.ts'
import { isLocalHost } from '../core/prod-config.ts'

export type Server = {
    host: string
    port: number
    // TLS from the first byte (smtps), against STARTTLS (smtp).
    tls: boolean
    user: string | null
}

const REPLY_MS = 15_000
const SESSION_MS = 60_000
// RFC 5321 4.5.3.1.5 allows 512 octets a line; this is what is read before giving up.
const MOST_REPLY = 64 * 1024

export class MailError extends Error {}

const SILENT = 'The mail server did not answer.'
const SLOW = 'The mail server took too long to answer.'
const PLAIN =
    'The mail server does not offer a secure connection, so nothing was sent.'
const UNSURE =
    'The mail server’s certificate is not valid, so nothing was sent.'

export function parseServer(value: string): Server | null {
    const url = URL.parse(value)
    if (!url || (url.protocol !== 'smtp:' && url.protocol !== 'smtps:'))
        return null
    if (!url.hostname || url.password || url.search || url.hash) return null
    if (url.pathname && url.pathname !== '/') return null
    const tls = url.protocol === 'smtps:'
    return {
        host: url.hostname.replace(/^\[|\]$/g, ''),
        port: Number(url.port || (tls ? 465 : 587)),
        tls,
        user: url.username ? decodeURIComponent(url.username) : null,
    }
}

type Reply = { code: number; lines: string[] }

type Line = {
    reply(): Promise<Reply>
    send(text: string): Promise<Reply>
    // What arrived before the handshake is not to be believed after it (RFC 3207 section 6).
    secure(): Promise<void>
    close(): void
}

function failure(error: unknown): MailError {
    if (error instanceof MailError) return error
    const code = (error as NodeJS.ErrnoException).code ?? ''
    return new MailError(
        /CERT|TLS|SSL|ALTNAME|SELF_SIGNED|VERIFY/.test(code) ? UNSURE : SILENT,
    )
}

function lineOf(
    ctx: Ctx,
    first: Socket,
    server: Server,
    replyMs: number,
): Line {
    let socket = first
    let buffered = ''
    let broken: MailError | null = null
    let wake: (() => void) | null = null
    const data = (chunk: Buffer): void => {
        buffered += chunk.toString('latin1')
        if (buffered.length > MOST_REPLY) {
            broken = new MailError(SILENT)
            socket.destroy()
        }
        wake?.()
    }
    const failed = (error: unknown): void => {
        broken ??= failure(error)
        wake?.()
    }
    const closed = (): void => failed(new MailError(SILENT))
    const listen = (): void => {
        socket.on('data', data).on('error', failed).on('close', closed)
    }
    const unlisten = (): void => {
        socket.off('data', data).off('close', closed)
    }
    listen()

    const complete = (): Reply | null => {
        const lines: string[] = []
        let at = 0
        for (;;) {
            const end = buffered.indexOf('\n', at)
            if (end < 0) return null
            const line = buffered.slice(at, end).replace(/\r$/, '')
            at = end + 1
            const match = /^([2-5]\d\d)([ -]?)(.*)$/.exec(line)
            if (!match) throw new MailError(SILENT)
            lines.push(match[3] as string)
            if (match[2] !== '-') {
                buffered = buffered.slice(at)
                return { code: Number(match[1]), lines }
            }
        }
    }

    const reply = async (): Promise<Reply> => {
        const late = setTimeout(() => failed(new MailError(SLOW)), replyMs)
        try {
            for (;;) {
                const found = complete()
                if (found) return found
                if (broken) throw broken
                await new Promise<void>((resolve) => (wake = resolve))
                wake = null
            }
        } finally {
            clearTimeout(late)
        }
    }

    return {
        reply,
        send(text) {
            socket.write(`${text}\r\n`)
            return reply()
        },
        async secure() {
            unlisten()
            buffered = ''
            try {
                socket = await ctx.secure!(socket, server.host)
            } catch (error) {
                throw failure(error)
            }
            listen()
        },
        close() {
            unlisten()
            socket.destroy()
        },
    }
}

function expected(reply: Reply, code: number, refused?: string): Reply {
    if (reply.code === code) return reply
    throw new MailError(
        refused ?? `The mail server refused the mail (${reply.code}).`,
    )
}

async function greet(line: Line): Promise<string[]> {
    const reply = expected(await line.send('EHLO [127.0.0.1]'), 250)
    return reply.lines.slice(1).map((each) => each.toUpperCase())
}

const base64 = (text: string): string => Buffer.from(text).toString('base64')

async function signIn(
    line: Line,
    offered: string[],
    user: string,
    password: string,
): Promise<void> {
    const ways = offered.find((each) => /^AUTH[ =]/.test(each)) ?? ''
    const refused = 'The mail server refused the password.'
    if (/\bPLAIN\b/.test(ways) || !/\bLOGIN\b/.test(ways)) {
        const said = base64(`\0${user}\0${password}`)
        expected(await line.send(`AUTH PLAIN ${said}`), 235, refused)
        return
    }
    expected(await line.send('AUTH LOGIN'), 334, refused)
    expected(await line.send(base64(user)), 334, refused)
    expected(await line.send(base64(password)), 235, refused)
}

// RFC 5321 4.5.2: a line that opens with a dot gets one more.
export const stuffed = (message: string): string =>
    message.replace(/\r?\n/g, '\r\n').replace(/^\./gm, '..')

export async function sendMail(
    ctx: Ctx,
    server: Server,
    password: string | null,
    envelope: { from: string; to: string },
    message: string,
    { replyMs = REPLY_MS } = {},
): Promise<void> {
    if (!ctx.dial || !ctx.secure) throw new MailError(SILENT)
    const local = isLocalHost(
        server.host.includes(':') ? `[${server.host}]` : server.host,
    )
    let socket: Socket
    try {
        socket = await ctx.dial({
            host: server.host,
            port: server.port,
            tls: server.tls,
            timeoutMs: REPLY_MS,
        })
    } catch (error) {
        throw (error as Error).name === 'TimeoutError' ?
                new MailError(SLOW)
            :   failure(error)
    }
    const line = lineOf(ctx, socket, server, replyMs)
    const limit = setTimeout(() => socket.destroy(), SESSION_MS)
    try {
        expected(await line.reply(), 220)
        let offered = await greet(line)
        let secure = server.tls
        if (!secure) {
            if (offered.includes('STARTTLS')) {
                expected(await line.send('STARTTLS'), 220, PLAIN)
                await line.secure()
                secure = true
                offered = await greet(line)
            } else if (!local) throw new MailError(PLAIN)
        }
        if (server.user && password !== null)
            await signIn(line, offered, server.user, password)
        const unknown = 'The mail server refused this address.'
        expected(await line.send(`MAIL FROM:<${envelope.from}>`), 250)
        const taken = await line.send(`RCPT TO:<${envelope.to}>`)
        if (taken.code !== 250 && taken.code !== 251)
            throw new MailError(unknown)
        expected(await line.send('DATA'), 354)
        expected(
            await line.send(`${stuffed(message).replace(/(\r\n)*$/, '')}\r\n.`),
            250,
        )
        // It is taken: a server that hangs up now has lost nothing.
        await line.send('QUIT').catch(() => undefined)
    } finally {
        clearTimeout(limit)
        line.close()
    }
}

export const isAddress = (text: string): boolean =>
    text.length <= 254
    && /^[A-Za-z0-9!#$%&'*+/=?^_`{|}~.-]{1,64}@[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?$/.test(
        text,
    )
    && !/^\.|\.\.|\.@/.test(text)
