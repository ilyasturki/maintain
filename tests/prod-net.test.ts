import { expect, test } from 'bun:test'
import { isPrivateHost, request } from '../src/detectors/prod/net.ts'
import type { ProdConfig } from '../src/core/prod-config.ts'
import type { App } from '../src/core/registry.ts'
import { checkTls } from '../src/detectors/prod/tls.ts'
import { fakeCtx } from './kit.ts'

const PRIVATE = [
    'localhost',
    'db.internal',
    'printer.local',
    'intranet',
    '127.0.0.1',
    '127.1',
    '0.0.0.0',
    '0',
    '10.1.2.3',
    '169.254.169.254',
    '172.16.0.1',
    '172.31.255.255',
    '192.168.1.1',
    '100.64.0.1',
    '2130706433',
    '0x7f000001',
    '0x7f.0.0.1',
    '017700000001',
    '0177.0.0.1',
    '[::]',
    '::',
    '[::1]',
    '::ffff:127.0.0.1',
    '::ffff:7f00:1',
    '[::ffff:7f00:1]',
    '::ffff:a00:1',
    '0:0:0:0:0:ffff:7f00:1',
    '::7f00:1',
    '[fe80::1]',
    'fe80::1%eth0',
    'fc00::1',
    'fd12:3456::1',
    '64:ff9b::7f00:1',
    '2002:7f00:1::1',
    '64:ff9b:1::7f00:1',
    '2001:0:7f00:1::1',
    '::ffff:0:7f00:1',
    'fec0::1',
    '100::1',
    '5f00::1',
    '168.63.129.16',
    'ff02::1',
    '224.0.0.1',
    '255.255.255.255',
]

const PUBLIC = [
    'example.com',
    'www.example.com',
    '93.184.216.34',
    '8.8.8.8',
    '172.32.0.1',
    '100.128.0.1',
    '2606:4700:4700::1111',
    '::ffff:5db8:d822',
    '[2001:db8::1]',
]

test('every spelling of a private address is private', () => {
    for (const host of PRIVATE)
        expect([host, isPrivateHost(host)]).toEqual([host, true])
})

test('public names and addresses are not private', () => {
    for (const host of PUBLIC)
        expect([host, isPrivateHost(host)]).toEqual([host, false])
})

function resolving(table: Record<string, string[]>) {
    const ctx = fakeCtx({
        fetch: { 'https://shop.example.com/': { body: 'ok' } },
    })
    return Object.assign(ctx, {
        async resolve(host: string): Promise<string[]> {
            const found = table[host]
            if (!found) throw new Error('ENOTFOUND')
            return found
        },
    })
}

test('a public name that resolves to a private address is refused before any request', async () => {
    const ctx = resolving({ 'shop.example.com': ['93.184.216.34', '10.0.0.7'] })
    const reply = await request(ctx, 'https://shop.example.com/', {
        version: '1',
        configuredHost: 'shop.example.com',
    })
    expect(reply.failure?.kind).toBe('blocked')
    expect(reply.failure?.text).toContain('private address')
    expect(ctx.calls.some((c) => c.kind === 'fetch')).toBe(false)
})

test('a name that resolves to public addresses is fetched', async () => {
    const ctx = resolving({ 'shop.example.com': ['93.184.216.34'] })
    const reply = await request(ctx, 'https://shop.example.com/', {
        version: '1',
        configuredHost: 'shop.example.com',
    })
    expect(reply.failure).toBeNull()
    expect(reply.status).toBe(200)
})

test('a configured private host is probed even though it resolves to a private address', async () => {
    const ctx = fakeCtx({ fetch: { 'https://nas.local/': { body: 'ok' } } })
    const reply = await request(
        Object.assign(ctx, { resolve: async () => ['192.168.1.5'] }),
        'https://nas.local/',
        { version: '1', configuredHost: 'nas.local' },
    )
    expect(reply.failure).toBeNull()
})

test('the certificate check does not connect to a public name that resolves to a private address', async () => {
    const ctx = resolving({ 'shop.example.com': ['127.0.0.1'] })
    const found = await checkTls({
        app: {} as App,
        ctx,
        tier: 'prod',
        config: { urls: ['https://shop.example.com'] } as ProdConfig,
    })
    expect(found).toEqual([])
    expect(ctx.calls.some((c) => c.kind === 'tls')).toBe(false)
})
