import { afterEach, expect, test } from 'bun:test'
import { type Ctx, realCtx } from '../src/core/ctx.ts'
import { guessAddress } from '../src/core/copies.ts'
import { openDb } from '../src/core/db.ts'
import { addApp, addressOf, setUrl, typeUrl } from '../src/core/registry.ts'
import { publicFetch } from '../src/fix/outside.ts'
import { makeRepo } from './kit.ts'

const cleanups: (() => unknown)[] = []
afterEach(async () => {
    for (const clean of cleanups.splice(0).toReversed()) await clean()
})

const NAMES: Record<string, string> = {
    'shop.example': '93.184.215.14',
    'nas.example': '192.168.1.5',
}

type Asked = { url: string; host: string | null }

function network(moves: Record<string, string> = {}) {
    const asked: Asked[] = []
    const ctx: Ctx = {
        ...realCtx({ quiet: true }),
        resolve: async (host) => [NAMES[host] ?? '127.0.0.1'],
        fetch: async (input, init) => {
            const host = new Headers(init?.headers).get('host')
            asked.push({ url: String(input), host })
            const to = moves[host ?? '']
            return to ?
                    new Response(null, {
                        status: 302,
                        headers: { location: to },
                    })
                :   new Response('hi')
        },
    }
    return { ctx, asked }
}

async function added(ctx: Ctx, homepage: string) {
    const repo = makeRepo()
    cleanups.push(() => repo.cleanup())
    repo.commit('feat: app', {
        'package.json': JSON.stringify({ name: 'shop', homepage }),
    })
    const db = openDb(':memory:')
    const { app } = await addApp(db, ctx, repo.path)
    return { db, app: await guessAddress(db, ctx, app) }
}

test('a home address guessed from the app is neither visited nor kept', async () => {
    for (const homepage of [
        'http://192.168.1.57:47935/x',
        'https://nas.example',
        'https://shop.example:8443',
        'http://[::1]/',
    ]) {
        const { ctx, asked } = network()
        const { app } = await added(ctx, homepage)
        expect([homepage, app.url ?? null, asked]).toEqual([homepage, null, []])
    }
    const { ctx } = network()
    expect((await added(ctx, 'https://shop.example')).app.url).toBe(
        'https://shop.example/',
    )
})

test('a private address stored by a guess reads as none until it is typed', async () => {
    const { ctx } = network()
    const { db, app } = await added(ctx, '')
    const home = 'http://192.168.1.57:8080/'
    expect(addressOf(db, setUrl(db, app, home))).toBeNull()
    expect(addressOf(db, typeUrl(db, app, home))).toBe(home)
    expect(addressOf(db, setUrl(db, app, 'http://10.0.0.1/'))).toBeNull()
})

test('a visit dials the address it checked, and no redirect leads home', async () => {
    const plain = network()
    await publicFetch(plain.ctx)('http://shop.example/a')
    expect(plain.asked).toEqual([
        { url: 'http://93.184.215.14/a', host: 'shop.example' },
    ])
    for (const to of [
        'http://192.168.1.57/',
        'http://127.0.0.1/',
        'https://nas.example/',
        'http://shop.example:47935/',
    ]) {
        const { ctx, asked } = network({ 'shop.example': to })
        await expect(publicFetch(ctx)('http://shop.example/')).rejects.toThrow(
            'refused address',
        )
        expect([to, asked.length]).toEqual([to, 1])
    }
})
