import { expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Home } from '../src/api/product.ts'
import { startServer } from '../src/api/server.ts'
import { fakeCtx } from '../src/core/ctx.ts'
import { openDb } from '../src/core/db.ts'
import { makeHome } from './kit.ts'
import { stubEngine } from './stub-engine.ts'

const NOW = new Date('2026-03-10T12:00:00.000Z')

function setup(
    token: string | null = null,
    host = '127.0.0.1',
    onLink?: (path: string) => void,
    uiDir: string | null = null,
    hosted = false,
) {
    const ctx = fakeCtx({ now: NOW })
    const server = startServer({
        env: {
            db: openDb(':memory:'),
            ctx,
            configDir: '/nonexistent',
            version: '1',
            home: makeHome().path,
            engine: stubEngine(),
            hosted,
            signInWith: 'TEST-exec maintain start',
        },
        port: 0,
        host,
        uiDir,
        token,
        onLink,
    })
    return { server, base: `http://127.0.0.1:${server.port}`, ctx }
}

const form = (token: string) => ({
    method: 'POST',
    redirect: 'manual' as const,
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ token }).toString(),
})

async function sessionCookie(base: string, token: string): Promise<string> {
    const ok = await fetch(`${base}/login`, form(token))
    expect(ok.status).toBe(303)
    return (ok.headers.get('set-cookie') ?? '').split(';')[0] as string
}

test('off loopback the server needs a token', () => {
    expect(() => setup(null, '0.0.0.0')).toThrow(/without a token/)
})

test('a token set on loopback is required too, and POST /login gives a session cookie', async () => {
    const { server, base } = setup('s3cret')
    try {
        expect((await fetch(`${base}/api/home`)).status).toBe(401)
        const locked = await fetch(`${base}/`)
        expect(locked.status).toBe(401)
        expect(await locked.text()).toContain('action="/login"')
        const cookie = await sessionCookie(base, 's3cret')
        expect(
            (await fetch(`${base}/api/home`, { headers: { cookie } })).status,
        ).toBe(200)
        expect(
            (
                await fetch(`${base}/api/home`, {
                    headers: { cookie: 'maintain_session=wrong' },
                })
            ).status,
        ).toBe(401)
        const json = await fetch(`${base}/login`, {
            method: 'POST',
            redirect: 'manual',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ token: 's3cret' }),
        })
        expect(json.status).toBe(303)
    } finally {
        server.stop(true)
    }
})

test('with no token on loopback nothing is gated', async () => {
    const { server, base } = setup(null)
    try {
        expect((await fetch(`${base}/api/home`)).status).toBe(200)
    } finally {
        server.stop(true)
    }
})

test('the session cookie is an opaque id with strict flags, Secure behind https', async () => {
    const { server, base } = setup('s3cret')
    try {
        const plain = await fetch(`${base}/login`, form('s3cret'))
        const set = plain.headers.get('set-cookie') ?? ''
        expect(set).not.toContain('s3cret')
        expect(set).toMatch(/^maintain_session=[0-9a-f]{64};/)
        expect(set).toContain('HttpOnly')
        expect(set).toContain('SameSite=Strict')
        expect(set).toContain('Path=/')
        expect(set).not.toContain('Secure')
        const proxied = await fetch(base + '/login', {
            ...form('s3cret'),
            headers: {
                ...form('s3cret').headers,
                'x-forwarded-proto': 'https',
            },
        })
        expect(proxied.headers.get('set-cookie')).toContain('; Secure')
    } finally {
        server.stop(true)
    }
})

test('GET /login serves a form and ignores ?token=', async () => {
    const { server, base } = setup('s3cret')
    try {
        const page = await fetch(`${base}/login?token=s3cret`, {
            redirect: 'manual',
        })
        expect(page.status).toBe(200)
        expect(page.headers.get('set-cookie')).toBeNull()
        const text = await page.text()
        expect(text).toContain('method="post"')
        expect(text).not.toContain('<script')
        expect((await fetch(`${base}/api/home`)).status).toBe(401)
    } finally {
        server.stop(true)
    }
})

test('a wrong token is 401 and a foreign Origin is 403', async () => {
    const { server, base } = setup('s3cret')
    try {
        const wrong = await fetch(`${base}/login`, form('nope'))
        expect(wrong.status).toBe(401)
        expect(wrong.headers.get('set-cookie')).toBeNull()
        const foreign = await fetch(`${base}/login`, {
            ...form('s3cret'),
            headers: {
                ...form('s3cret').headers,
                origin: 'https://evil.example',
            },
        })
        expect(foreign.status).toBe(403)
    } finally {
        server.stop(true)
    }
})

test('login is limited to 5 attempts a minute, even with the right token', async () => {
    const { server, base, ctx } = setup('s3cret')
    try {
        for (let i = 0; i < 5; i++)
            expect((await fetch(`${base}/login`, form('nope'))).status).toBe(
                401,
            )
        const blocked = await fetch(`${base}/login`, form('s3cret'))
        expect(blocked.status).toBe(429)
        expect(Number(blocked.headers.get('retry-after'))).toBeGreaterThan(0)
        ctx.setNow(new Date(NOW.getTime() + 61_000))
        expect((await fetch(`${base}/login`, form('s3cret'))).status).toBe(303)
    } finally {
        server.stop(true)
    }
})

test('every response carries the security headers', async () => {
    const { server, base } = setup('s3cret')
    try {
        const cookie = await sessionCookie(base, 's3cret')
        const responses = [
            await fetch(`${base}/api/home`, { headers: { cookie } }),
            await fetch(`${base}/api/nope`, { headers: { cookie } }),
            await fetch(`${base}/`, { headers: { cookie } }),
            await fetch(`${base}/login`),
            await fetch(`${base}/login`, form('nope')),
            await fetch(`${base}/api/home`),
            await fetch(`${base}/`),
            await fetch(`${base}/`, { method: 'PUT', headers: { cookie } }),
        ]
        expect(responses.map((r) => r.status)).toEqual([
            200, 404, 404, 200, 401, 401, 401, 405,
        ])
        for (const response of responses) {
            expect(response.headers.get('x-content-type-options')).toBe(
                'nosniff',
            )
            expect(response.headers.get('referrer-policy')).toBe('no-referrer')
            const csp = response.headers.get('content-security-policy') ?? ''
            expect(csp).toContain("default-src 'none'")
            expect(csp).toContain("script-src 'self'")
            expect(csp).toContain("frame-ancestors 'none'")
        }
    } finally {
        server.stop(true)
    }
})

test('a browser form post with Origin null is accepted only when Sec-Fetch-Site says same-origin', async () => {
    const { server, base } = setup('s3cret')
    try {
        const post = (site: string) =>
            fetch(`${base}/login`, {
                ...form('s3cret'),
                headers: {
                    ...form('s3cret').headers,
                    origin: 'null',
                    'sec-fetch-site': site,
                },
            })
        expect((await post('same-origin')).status).toBe(303)
        expect((await post('cross-site')).status).toBe(403)
    } finally {
        server.stop(true)
    }
})

test('a one-time login link opens a session once, and a bearer token works for scripts', async () => {
    let link = ''
    const { server, base } = setup('s3cret', '127.0.0.1', (path) => {
        link = path
    })
    try {
        expect(link).toMatch(/^\/login\/[0-9a-f]{48}$/)
        expect((await fetch(`${base}/api/home`)).status).toBe(401)
        const opened = await fetch(base + link, { redirect: 'manual' })
        expect(opened.status).toBe(303)
        const cookie = opened.headers.get('set-cookie') ?? ''
        expect(cookie).toContain('HttpOnly')
        expect(cookie).not.toContain('s3cret')
        const session = cookie.split(';')[0] as string
        expect(
            (await fetch(`${base}/api/home`, { headers: { cookie: session } }))
                .status,
        ).toBe(200)
        const again = await fetch(base + link, { redirect: 'manual' })
        expect(again.status).toBe(401)
        expect(again.headers.get('set-cookie')).toBeNull()
        const bearer = (token: string) =>
            fetch(`${base}/api/home`, {
                headers: { authorization: `Bearer ${token}` },
            })
        expect((await bearer('s3cret')).status).toBe(200)
        expect((await bearer('wrong')).status).toBe(401)
    } finally {
        server.stop(true)
    }
})

test('hosted, someone without a session is sent to the person who hosts it, never to a command', async () => {
    let link = ''
    const { server, base } = setup(
        's3cret',
        '127.0.0.1',
        (path) => {
            link = path
        },
        null,
        true,
    )
    try {
        await fetch(base + link, { redirect: 'manual' })
        const pages = await Promise.all(
            [
                fetch(base + link),
                fetch(`${base}/login`),
                fetch(base),
                fetch(`${base}/login`, form('nope')),
            ].map(async (asked) => (await asked).text()),
        )
        for (const page of pages) {
            expect(page).toContain('Ask the person who hosts it for a new one')
            expect(page).not.toMatch(/<code|TEST-exec|start|its computer/)
            expect(page).toMatch(
                /<details[^>]*>.*I have the password.*name="token".*<\/details>/s,
            )
        }
        expect(pages[0]).toContain('already been used')
        expect(pages[1]).not.toContain('<details open')
        expect(pages[3]).toContain('<details open')
        expect(pages[3]).toContain('This is not the password.')
        expect((await fetch(`${base}/login`, form('s3cret'))).status).toBe(303)
    } finally {
        server.stop(true)
    }
})

test('on one’s own computer, a used link still says what to run', async () => {
    const { server, base } = setup('s3cret')
    try {
        const page = await (await fetch(`${base}/login/used`)).text()
        expect(page).toContain('<code>TEST-exec maintain start</code>')
        expect(page).not.toContain('<details')
    } finally {
        server.stop(true)
    }
})

test('a request whose Host is not loopback is refused', async () => {
    const { server, base } = setup()
    try {
        const rebound = await fetch(`${base}/api/home`, {
            headers: { host: 'evil.example' },
        })
        expect(rebound.status).toBe(403)
    } finally {
        server.stop(true)
    }
})

test('the old addresses are gone', async () => {
    const { server, base } = setup()
    try {
        for (const path of ['inbox', 'status', 'findings', 'apps', 'events'])
            expect((await fetch(`${base}/api/${path}`)).status, path).toBe(404)
    } finally {
        server.stop(true)
    }
})

test('the face and the style of the login page are served to anyone, and nothing else is', async () => {
    const ui = mkdtempSync(join(tmpdir(), 'maintain-ui-'))
    mkdirSync(join(ui, 'look'))
    writeFileSync(join(ui, 'index.html'), 'the product')
    writeFileSync(join(ui, 'look', 'look.css'), 'body{}')
    writeFileSync(join(ui, 'look', 'OFL.txt'), 'SIL OPEN FONT LICENSE')
    const { server, base } = setup('s3cret', '127.0.0.1', undefined, ui)
    try {
        const css = await fetch(`${base}/look/look.css`)
        expect(css.status).toBe(200)
        expect(css.headers.get('content-type')).toContain('text/css')
        expect(await (await fetch(`${base}/look/OFL.txt`)).text()).toContain(
            'OPEN FONT LICENSE',
        )
        expect((await fetch(`${base}/look/missing.css`)).status).toBe(404)
        for (const path of [
            '/index.html',
            '/look/../index.html',
            '/look/%2e%2e/index.html',
        ])
            expect(await (await fetch(base + path)).text(), path).not.toContain(
                'the product',
            )
    } finally {
        server.stop(true)
        rmSync(ui, { recursive: true })
    }
})

test('only the page itself, or a holder of the token, may change anything', async () => {
    const { server, base } = setup('s3cret')
    try {
        const cookie = await sessionCookie(base, 's3cret')
        const header = { 'x-maintain': '1' }
        const bearer = { authorization: 'Bearer s3cret' }
        const pause = async (headers: Record<string, string>) =>
            (
                await fetch(`${base}/api/home/pause`, {
                    method: 'POST',
                    headers,
                })
            ).status
        const paused = async () =>
            (
                (await (
                    await fetch(`${base}/api/home`, { headers: bearer })
                ).json()) as Home
            ).status.paused
        const refusals: Record<string, string>[] = [
            { cookie },
            { cookie, ...header },
            { cookie, ...header, origin: 'https://evil.example' },
            { cookie, ...header, origin: 'null' },
            { cookie, origin: base },
        ]
        for (const refused of refusals)
            expect([refused, await pause(refused)]).toEqual([refused, 403])
        expect(await pause({ ...header, origin: base })).toBe(401)
        expect(await pause({ authorization: 'Bearer wrong' })).toBe(401)
        expect(await paused()).toBe(false)
        expect(await pause({ cookie, ...header, origin: base })).toBe(200)
        expect(await paused()).toBe(true)
        expect(await pause(bearer)).toBe(200)
    } finally {
        server.stop(true)
    }
})

test('with no token the same rule holds', async () => {
    const { server, base } = setup(null)
    try {
        const pause = async (headers: Record<string, string>) =>
            (
                await fetch(`${base}/api/home/pause`, {
                    method: 'POST',
                    headers,
                })
            ).status
        const header = { 'x-maintain': '1' }
        expect(await pause({})).toBe(403)
        expect(await pause(header)).toBe(403)
        expect(await pause({ origin: base })).toBe(403)
        expect(await pause({ ...header, origin: 'https://evil.example' })).toBe(
            403,
        )
        expect(await pause({ authorization: 'Bearer anything' })).toBe(403)
        expect(await pause({ ...header, origin: base })).toBe(200)
    } finally {
        server.stop(true)
    }
})
