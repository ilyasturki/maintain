import { expect, test } from 'bun:test'
import { createPublicKey, verify } from 'node:crypto'
import {
    aes128gcm,
    encrypt,
    newKey,
    publicKey,
    vapid,
} from '../src/notify/push.ts'

const from64 = (text: string): Buffer => Buffer.from(text, 'base64url')

test('push: a record is coded as the example of RFC 8188 section 3.1', () => {
    const coded = aes128gcm(
        Buffer.from('I am the walrus'),
        from64('yqdlZ-tYemfogSmv7Ws5PQ'),
        from64('I1BsxtFttlv3u_Oo94xnmw'),
    )
    expect(coded.toString('base64url')).toBe(
        'I1BsxtFttlv3u_Oo94xnmwAAEAAA-NAVub2qFgBEuQKRapoZu-IxkIva3MEB1PD-ly8Thjg',
    )
})

test('push: a message is encrypted as the example of RFC 8291 appendix A', () => {
    const body = encrypt(
        Buffer.from('When I grow up, I want to be a watermelon'),
        {
            p256dh: 'BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4',
            auth: 'BTBZMqHH6r4Tts7J_aSIgg',
        },
        {
            privateKey: from64('yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw'),
            salt: from64('DGv6ra1nlYgDCS1FRnbzlw'),
        },
    )
    expect(body.toString('base64url')).toBe(
        'DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN',
    )
})

test('push: the signature is one a push service can check (RFC 8292)', () => {
    const key = newKey()
    const now = new Date('2026-03-10T08:00:00Z')
    const header = vapid(
        key,
        'https://push.example.net/push/abc',
        'https://maintain.example.org',
        now,
    )
    const [, head, claims, signature, k] =
        /^vapid t=([\w-]+)\.([\w-]+)\.([\w-]+), k=([\w-]+)$/.exec(header)!
    expect(k).toBe(publicKey(key))
    expect(JSON.parse(String(from64(head!)))).toEqual({
        typ: 'JWT',
        alg: 'ES256',
    })
    expect(JSON.parse(String(from64(claims!)))).toEqual({
        aud: 'https://push.example.net',
        exp: now.getTime() / 1000 + 12 * 3600,
        sub: 'https://maintain.example.org',
    })
    const point = from64(k!)
    const theirs = createPublicKey({
        format: 'jwk',
        key: {
            kty: 'EC',
            crv: 'P-256',
            x: point.subarray(1, 33).toString('base64url'),
            y: point.subarray(33).toString('base64url'),
        },
    })
    expect(
        verify(
            'sha256',
            Buffer.from(`${head}.${claims}`),
            { key: theirs, dsaEncoding: 'ieee-p1363' },
            from64(signature!),
        ),
    ).toBe(true)
})
