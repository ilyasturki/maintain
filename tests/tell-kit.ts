import {
    createDecipheriv,
    createECDH,
    hkdfSync,
    randomBytes,
} from 'node:crypto'
import { type Socket, createServer } from 'node:net'

// A browser that subscribed: it alone can read what is sent to it.
export function browser(endpoint: string) {
    const ecdh = createECDH('prime256v1')
    ecdh.generateKeys()
    const auth = randomBytes(16)
    const derived = (
        ikm: Uint8Array,
        salt: Uint8Array,
        info: Uint8Array | string,
        length: number,
    ): Buffer => Buffer.from(hkdfSync('sha256', ikm, salt, info, length))
    return {
        subscription: {
            endpoint,
            keys: {
                p256dh: ecdh.getPublicKey().toString('base64url'),
                auth: auth.toString('base64url'),
            },
        },
        read(body: Buffer): { title: string; body: string; path: string } {
            const salt = body.subarray(0, 16)
            const length = body[20]!
            const theirs = body.subarray(21, 21 + length)
            const sealed = body.subarray(21 + length)
            const ikm = derived(
                ecdh.computeSecret(theirs),
                auth,
                Buffer.concat([
                    Buffer.from('WebPush: info\0'),
                    ecdh.getPublicKey(),
                    theirs,
                ]),
                32,
            )
            const decipher = createDecipheriv(
                'aes-128-gcm',
                derived(ikm, salt, 'Content-Encoding: aes128gcm\0', 16),
                derived(ikm, salt, 'Content-Encoding: nonce\0', 12),
            )
            decipher.setAuthTag(sealed.subarray(-16))
            const plain = Buffer.concat([
                decipher.update(sealed.subarray(0, -16)),
                decipher.final(),
            ])
            expect(plain.at(-1)).toBe(2)
            return JSON.parse(String(plain.subarray(0, -1)))
        },
    }
}

const expect = (value: unknown) => ({
    toBe(wanted: unknown) {
        if (value !== wanted) throw new Error(`${value} is not ${wanted}`)
    },
})

export type Received = {
    from: string
    to: string
    auth: string | null
    // As it came, lines ended by CRLF, the added dots taken off.
    data: string
}

export type MailServer = {
    port: number
    mails: Received[]
    mood: { silent?: boolean; password?: boolean; refuseRcpt?: boolean }
    stop(): void
}

export function mailServer(
    offered = ['AUTH PLAIN LOGIN'],
): Promise<MailServer> {
    const mails: Received[] = []
    const mood: MailServer['mood'] = {}
    const sockets = new Set<Socket>()
    const server = createServer((socket) => {
        sockets.add(socket)
        socket.on('error', () => undefined)
        if (mood.silent) return
        let buffered = ''
        let data: string[] | null = null
        let auth: string | null = null
        let from = ''
        let to = ''
        const say = (line: string) => socket.write(`${line}\r\n`)
        say('220 ready')
        socket.on('data', (chunk) => {
            buffered += chunk.toString('latin1')
            for (;;) {
                const end = buffered.indexOf('\r\n')
                if (end < 0) return
                const line = buffered.slice(0, end)
                buffered = buffered.slice(end + 2)
                if (data) {
                    if (line === '.') {
                        mails.push({ from, to, auth, data: data.join('\r\n') })
                        data = null
                        say('250 queued')
                    } else data.push(line.replace(/^\./, ''))
                } else if (line.startsWith('EHLO')) {
                    socket.write(
                        ['fake', ...offered]
                            .map(
                                (each, at, all) =>
                                    `250${at < all.length - 1 ? '-' : ' '}${each}\r\n`,
                            )
                            .join(''),
                    )
                } else if (line.startsWith('AUTH PLAIN ')) {
                    auth = String(Buffer.from(line.slice(11), 'base64'))
                    say(mood.password ? '535 no' : '235 ok')
                } else if (line.startsWith('MAIL FROM:')) {
                    from = line.slice(11, -1)
                    say('250 ok')
                } else if (line.startsWith('RCPT TO:')) {
                    to = line.slice(9, -1)
                    say(mood.refuseRcpt ? '550 unknown' : '250 ok')
                } else if (line === 'DATA') {
                    data = []
                    say('354 go on')
                } else if (line === 'QUIT') say('221 bye')
                else say('502 not this')
            }
        })
    })
    return new Promise((resolve) =>
        server.listen(0, '127.0.0.1', () =>
            resolve({
                port: (server.address() as { port: number }).port,
                mails,
                mood,
                stop() {
                    for (const socket of sockets) socket.destroy()
                    server.close()
                },
            }),
        ),
    )
}

export type Mail = {
    headers: string
    subject: string
    text: string
    html: string
}

export function readMail(data: string): Mail {
    const headers = data.slice(0, data.indexOf('\r\n\r\n'))
    const part = (type: string): string => {
        const found = new RegExp(
            `Content-Type: ${type}; charset=utf-8\\r\\nContent-Transfer-Encoding: base64\\r\\n\\r\\n([A-Za-z0-9+/=\\r\\n]+)`,
        ).exec(data)
        return Buffer.from(found![1]!, 'base64').toString()
    }
    const subject = /^Subject: ((?:.|\r\n )*)$/m
        .exec(headers)![1]!
        .replace(/\r\n /g, ' ')
        .replace(/\?= =\?UTF-8\?B\?/g, '?==?UTF-8?B?')
        .replace(/=\?UTF-8\?B\?([^?]*)\?=/g, (_, base) =>
            Buffer.from(base, 'base64').toString(),
        )
        .trim()
    return {
        headers,
        subject,
        text: part('text/plain'),
        html: part('text/html'),
    }
}
