import {
    createCipheriv,
    createECDH,
    createPrivateKey,
    generateKeyPairSync,
    hkdfSync,
    randomBytes,
    sign,
} from 'node:crypto'
import type { Ctx } from '../core/ctx.ts'
import { isPublic, publicFetch } from '../fix/outside.ts'

export type Subscription = { endpoint: string; p256dh: string; auth: string }

// The signing key, as a JSON Web Key.
export type PushKey = { d: string; x: string; y: string }

const RECORD_SIZE = 4096
// RFC 8291 section 4: 4096 octets less the header, one delimiter and the tag.
export const MOST_BYTES = 3993
const TTL_SECONDS = 2 * 24 * 3600
const TOKEN_SECONDS = 12 * 3600
const TIMEOUT_MS = 15_000

const from64 = (text: string): Buffer => Buffer.from(text, 'base64url')
const to64 = (bytes: Uint8Array | string): string =>
    Buffer.from(bytes).toString('base64url')

const derived = (
    ikm: Uint8Array,
    salt: Uint8Array,
    info: Uint8Array | string,
    length: number,
): Buffer => Buffer.from(hkdfSync('sha256', ikm, salt, info, length))

// RFC 8188, one record.
export function aes128gcm(
    plaintext: Uint8Array,
    ikm: Uint8Array,
    salt: Uint8Array,
    keyid: Uint8Array = new Uint8Array(),
    recordSize = RECORD_SIZE,
): Buffer {
    const key = derived(ikm, salt, 'Content-Encoding: aes128gcm\0', 16)
    const nonce = derived(ikm, salt, 'Content-Encoding: nonce\0', 12)
    const header = Buffer.alloc(21)
    header.set(salt)
    header.writeUInt32BE(recordSize, 16)
    header.writeUInt8(keyid.length, 20)
    const cipher = createCipheriv('aes-128-gcm', key, nonce)
    return Buffer.concat([
        header,
        keyid,
        cipher.update(plaintext),
        // The delimiter that ends the last record.
        cipher.update(Buffer.from([2])),
        cipher.final(),
        cipher.getAuthTag(),
    ])
}

// RFC 8291: throws when the browser's key is not a point of the curve.
export function encrypt(
    plaintext: Uint8Array,
    to: Pick<Subscription, 'p256dh' | 'auth'>,
    given: { privateKey?: Buffer; salt?: Buffer } = {},
): Buffer {
    const ecdh = createECDH('prime256v1')
    if (given.privateKey) ecdh.setPrivateKey(given.privateKey)
    else ecdh.generateKeys()
    const theirs = from64(to.p256dh)
    const ours = ecdh.getPublicKey()
    const auth = from64(to.auth)
    if (auth.length !== 16) throw new Error('not an authentication secret')
    const ikm = derived(
        ecdh.computeSecret(theirs),
        auth,
        Buffer.concat([Buffer.from('WebPush: info\0'), theirs, ours]),
        32,
    )
    return aes128gcm(plaintext, ikm, given.salt ?? randomBytes(16), ours)
}

export function newKey(): PushKey {
    const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' })
    const { d, x, y } = privateKey.export({ format: 'jwk' }) as PushKey
    return { d, x, y }
}

export const publicKey = ({ x, y }: PushKey): string =>
    to64(Buffer.concat([Buffer.from([4]), from64(x), from64(y)]))

// RFC 8292.
export function vapid(
    key: PushKey,
    endpoint: string,
    subject: string,
    now: Date,
): string {
    const claims = {
        aud: new URL(endpoint).origin,
        exp: Math.floor(now.getTime() / 1000) + TOKEN_SECONDS,
        sub: subject,
    }
    const said = `${to64(JSON.stringify({ typ: 'JWT', alg: 'ES256' }))}.${to64(JSON.stringify(claims))}`
    const signature = sign('sha256', Buffer.from(said), {
        key: createPrivateKey({
            key: { kty: 'EC', crv: 'P-256', ...key },
            format: 'jwk',
        }),
        dsaEncoding: 'ieee-p1363',
    })
    return `vapid t=${said}.${to64(signature)}, k=${publicKey(key)}`
}

export async function pushable(ctx: Ctx, endpoint: string): Promise<boolean> {
    return (
        URL.parse(endpoint)?.protocol === 'https:'
        && (await isPublic(ctx, endpoint))
    )
}

export async function sendPush(
    ctx: Ctx,
    key: PushKey,
    to: Subscription,
    subject: string,
    data: unknown,
): Promise<'sent' | 'gone'> {
    if (!(await pushable(ctx, to.endpoint)))
        throw new Error('The address of this device is not one to send to.')
    let response: Response
    try {
        response = await publicFetch(ctx)(to.endpoint, {
            method: 'POST',
            redirect: 'manual',
            headers: {
                authorization: vapid(key, to.endpoint, subject, ctx.now()),
                'content-encoding': 'aes128gcm',
                'content-type': 'application/octet-stream',
                ttl: String(TTL_SECONDS),
                urgency: 'high',
            },
            body: new Uint8Array(
                encrypt(Buffer.from(JSON.stringify(data)), to),
            ),
            signal: AbortSignal.timeout(TIMEOUT_MS),
        })
    } catch (error) {
        throw new Error(
            (error as Error).name === 'TimeoutError' ?
                'The notification service took too long to answer.'
            :   'The notification service did not answer.',
        )
    }
    await response.body?.cancel().catch(() => undefined)
    if (response.status === 404 || response.status === 410) return 'gone'
    if (response.status < 200 || response.status >= 300)
        throw new Error(
            `The notification service refused the notification (${response.status}).`,
        )
    return 'sent'
}
