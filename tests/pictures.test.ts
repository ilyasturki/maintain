import { afterEach, expect, test } from 'bun:test'
import {
    existsSync,
    mkdirSync,
    readFileSync,
    rmSync,
    writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { changeOf } from '../src/api/change.ts'
import { projectOf } from '../src/api/home.ts'
import { createRequest, getChange, patchChange } from '../src/core/changes.ts'
import { realCtx } from '../src/core/ctx.ts'
import { listApps, setFocus, setUrl, typeUrl } from '../src/core/registry.ts'
import type { FixEnv } from '../src/fix/env.ts'
import { attemptFix } from '../src/fix/index.ts'
import {
    browserWanted,
    findBrowser,
    keepPicture,
    stemOf,
} from '../src/fix/look.ts'
import { sandboxAvailable } from '../src/fix/sandbox.ts'
import { pictureApps } from '../src/fix/pictures.ts'
import { seeApps } from '../src/fix/starts.ts'
import { type World, makeWorld } from './fixkit.ts'
import { type Turn, scriptedEngine } from './scripted-engine.ts'

const sandboxed = test.skipIf(
    !(await sandboxAvailable(realCtx({ quiet: true }))),
)

const cleanups: (() => unknown)[] = []
afterEach(async () => {
    for (const clean of cleanups.splice(0).toReversed()) await clean()
})

// A browser whose "picture" is the PNG signature followed by the page's text.
const BROWSER = `#!/bin/sh
for a in "$@"; do
  case "$a" in --screenshot=*) out=\${a#--screenshot=};; esac
  url=$a
done
BUN_BE_BUN=1 /tmp/.maintain-run -e '
const own = /:4173/.test(process.argv[1])
if (!own) for (const name of ["NO_PROXY", "no_proxy"]) delete process.env[name]
const r = await fetch(process.argv[1], own ? {} : { proxy: "http://127.0.0.1:3128" })
await Bun.write(process.argv[2], new Blob([new Uint8Array([137,80,78,71]), await r.text()]))
' "$url" "$out"
`

const SERVER = `const pages = { '/': 'page.html', '/about': 'about.html' }
Bun.serve({ port: Number(process.env.PORT ?? 3000), fetch: async (r) => {
  const file = Bun.file(pages[new URL(r.url).pathname] ?? 'none')
  return (await file.exists()) ? new Response(await file.text(), { headers: { 'content-type': 'text/html' } }) : new Response('no', { status: 404 })
} })
`

async function shop(html = '<h1>Shop</h1>\n'): Promise<World> {
    const w = await makeWorld({
        detectors: [],
        config: '',
        files: {
            'package.json':
                '{"name":"shop","scripts":{"start":"bun server.js"}}',
            'server.js': SERVER,
            'page.html': html,
            'about.html': '<h1>About</h1>\n',
        },
    })
    cleanups.push(() => w.cleanup())
    w.env.sandbox = undefined
    w.env.allowUnsandboxed = undefined
    return w
}

async function build(w: World, ...turns: Turn[]): Promise<string> {
    w.env.engine = scriptedEngine(...turns)
    const id = createRequest(w.db, w.app.id, 'Change it', w.clock.at)
    expect((await attemptFix(w.env, id)).status).toBe('proposed')
    return id
}

const seen = (w: World, name: string | null): string | null =>
    name
    && readFileSync(join(w.env.home, 'pictures', name))
        .subarray(4)
        .toString()

const edit =
    (path: string, content: string, page = '/'): Turn =>
    async (_, hand) => {
        await hand('write', { path, content })
        return { page }
    }

function runnable(path: string): string {
    mkdirSync(join(path, '..'), { recursive: true })
    writeFileSync(path, BROWSER, { mode: 0o755 })
    return path
}

sandboxed(
    'a change that alters what is seen has a picture before and after, of its page',
    async () => {
        const w = await shop()
        // Beside the clone, in the folder its commands may write to.
        w.env.browser = runnable(
            join(`${w.env.home}/work/${w.app.id}.scratch`, 'browser.sh'),
        )
        const first = await build(w, edit('page.html', '<h1>New shop</h1>\n'))
        const change = getChange(w.db, first)
        expect(seen(w, change.beforePicture)).toBe('<h1>Shop</h1>\n')
        expect(seen(w, change.afterPicture)).toBe('<h1>New shop</h1>\n')

        const about = await build(
            w,
            edit('about.html', '<h1>Who we are</h1>\n', '/about'),
        )
        const other = getChange(w.db, about)
        expect(seen(w, other.beforePicture)).toBe('<h1>About</h1>\n')
        expect(seen(w, other.afterPicture)).toBe('<h1>Who we are</h1>\n')

        const served = await build(
            w,
            edit(
                'server.js',
                SERVER.replace(
                    'await file.text()',
                    "(await file.text()) + 'served'",
                ),
            ),
        )
        const code = getChange(w.db, served)
        expect(seen(w, code.beforePicture)).toBe('<h1>Shop</h1>\n')
        expect(seen(w, code.afterPicture)).toBe('<h1>Shop</h1>\nserved')

        const unseen = await build(w, edit('notes.txt', 'nothing to see\n'))
        const same = getChange(w.db, unseen)
        expect(same.afterPicture).not.toBeNull()
        expect(same.beforePicture).toBe(same.afterPicture)
        const shown = await changeOf(
            { ...w.env, version: '', configDir: w.env.configDir },
            unseen,
        )
        // This browser gives the first screen only, which proves nothing of the rest.
        expect(shown.before).toBeNull()
        expect(shown.proof).not.toContain('Nothing you can see')

        w.env.browser = null
        const blind = await build(w, edit('page.html', '<h1>Blind</h1>\n'))
        expect(getChange(w.db, blind)).toMatchObject({
            afterPicture: null,
            failure: null,
        })
    },
    120_000,
)

const LONG = (end: string) =>
    `<!doctype html><h1>Shop</h1><p style="margin-top:1500px">Below</p>${end}\n`

sandboxed.skipIf(!findBrowser({} as FixEnv))(
    'the pictures of a real browser hold the whole page, or never say it is the same',
    async () => {
        const after = async (html: string, ...change: [string, string]) => {
            const w = await shop(html)
            return changeOf(
                { ...w.env, version: '', configDir: w.env.configDir },
                await build(w, edit(...change)),
            )
        }
        const added = LONG('<button>Order</button>')
        const below = await after(LONG(''), 'page.html', added)
        expect(below.proof).not.toContain('Nothing you can see')
        expect(below.spot?.y).toBeGreaterThan(0.5)

        const unseen = ['notes.txt', 'nothing to see\n'] as const
        const same = await after(added, ...unseen)
        expect(same.proof).toEndWith('Nothing you can see has changed.')

        const panel =
            '<!doctype html><div style="height:300px;overflow:auto"><p style="height:900px">Long</p></div>\n'
        const inside = await after(panel, ...unseen)
        expect(inside.proof).not.toContain('Nothing you can see')

        const endless = LONG('<p style="margin-top:9000px">End</p>')
        const cut = await after(endless, ...unseen)
        expect(cut.proof).not.toContain('Nothing you can see')
    },
    120_000,
)

sandboxed(
    'an app has a picture from its address, taken again every day',
    async () => {
        const w = await shop()
        let text = 'one'
        let asked = 0
        const site = Bun.serve({
            port: 0,
            hostname: '127.0.0.1',
            fetch: () => {
                asked++
                return new Response(`<html>${text}</html>`, {
                    status: text ? 200 : 502,
                    headers: { 'content-type': 'text/html' },
                })
            },
        })
        cleanups.push(() => site.stop(true))
        w.env.browser = runnable(join(w.env.home, 'desks/picture/browser.sh'))
        await pictureApps(w.env)
        expect(asked).toBe(0)
        const home = `http://127.0.0.1:${site.port}/`
        // Guessed, it is not visited; typed, it is.
        setUrl(w.db, w.app, home)
        await pictureApps(w.env)
        expect(asked).toBe(0)
        typeUrl(w.db, w.app, home)
        const now = () => listApps(w.db)[0]?.picture ?? null
        await pictureApps(w.env)
        const first = now()
        expect(seen(w, first)).toBe('<html>one</html>')
        text = 'two'
        await pictureApps(w.env)
        expect(now()).toBe(first)
        const day = () => {
            w.clock.at = new Date(w.clock.at.getTime() + 25 * 3_600_000)
        }
        day()
        await pictureApps(w.env)
        const second = now()
        expect(seen(w, second)).toBe('<html>two</html>')
        expect(existsSync(join(w.env.home, 'pictures', first ?? ''))).toBe(
            false,
        )
        text = ''
        day()
        await pictureApps(w.env)
        expect(now()).toBe(second)
    },
    60_000,
)

sandboxed(
    'an app without an address shows its own page, renewed with each version, or says why not',
    async () => {
        const w = await shop('<h1>One</h1>\n')
        w.app = setFocus(w.db, w.ctx, w.app, 'maintain')
        const api = { ...w.env, version: '' } as Parameters<typeof projectOf>[0]
        const drawn = async () => (await projectOf(api, w.app.id)).drawn
        const now = () => listApps(w.db)[0]?.picture ?? null
        expect(await drawn()).toBe('Its picture comes once it has been opened.')
        w.env.browser = null
        await seeApps(w.env)
        expect(await drawn()).toContain(`takes ${browserWanted()}`)

        const later = () => {
            w.clock.at = new Date(w.clock.at.getTime() + 2 * 3_600_000)
        }
        w.env.browser = runnable(
            join(
                w.env.home,
                'desks/start',
                `${w.app.id}.scratch`,
                'browser.sh',
            ),
        )
        later()
        await seeApps(w.env)
        const first = now()
        expect(seen(w, first)).toBe('<h1>One</h1>\n')
        expect(await drawn()).toBeNull()

        const put = (file: string, text: string) => {
            w.repo.commit('next', { [file]: text })
            w.repo.git('push', '-q', 'origin', 'HEAD:main')
        }
        put('page.html', '<h1>Two</h1>\n')
        later()
        await seeApps(w.env)
        expect(seen(w, now())).toBe('<h1>Two</h1>\n')
        expect(existsSync(join(w.env.home, 'pictures', first ?? ''))).toBe(
            false,
        )

        put('server.js', 'oops}}')
        later()
        await seeApps(w.env)
        expect(seen(w, now())).toBe('<h1>Two</h1>\n')

        rmSync(join(w.repo.path, 'server.js'))
        put('package.json', '{"name":"shop"}')
        rmSync(join(w.repo.path, 'page.html'))
        rmSync(join(w.repo.path, 'about.html'))
        put('README.md', 'A library')
        later()
        await seeApps(w.env)
        expect(now()).toBeNull()
        expect(await drawn()).toBe(
            'It has no page to open, so there is no picture of it.',
        )
    },
    120_000,
)

const KILN = (color: string) =>
    `<!doctype html><meta name="viewport" content="width=device-width"><h1>Kiln Lane</h1><p>Evening classes.</p><button style="background:${color};color:#fff;border:0;padding:12px 24px">Book a class</button>\n`

// The files the addresses of pictures lead to.
const kept = (w: World, address: string | null | undefined): boolean =>
    !!address
    && existsSync(
        join(w.env.home, 'pictures', address.replace('/api/pictures/', '')),
    )

sandboxed.skipIf(!findBrowser({} as FixEnv))(
    'a change says where on its page it happens, and the app what was tried and how it looks online',
    async () => {
        const w = await shop(KILN('#27566b'))
        const api = { ...w.env, version: '' } as Parameters<typeof projectOf>[0]
        const id = await build(w, edit('page.html', KILN('#a8321a')))
        const { place, after } = await changeOf(api, id)
        expect(place?.route).toBe('/')
        for (const [piece, width] of [
            [place?.computer, 1280],
            [place?.phone, 780],
        ] as const) {
            expect(piece?.after.width).toBe(width)
            expect(piece!.after.bottom).toBeGreaterThan(piece!.after.top)
            expect(piece!.before.image).not.toBe(piece!.after.image)
            expect(kept(w, piece!.before.image)).toBe(true)
            expect(kept(w, piece!.after.image)).toBe(true)
        }
        expect(place?.computer?.after.image).toBe(after!)

        const about = await build(
            w,
            edit('about.html', '<h1>Who we are</h1>\n', '/about'),
        )
        expect((await changeOf(api, about)).place?.route).toBe('/about')
        const unseen = await build(w, edit('notes.txt', 'nothing to see\n'))
        expect((await changeOf(api, unseen)).place).toBeNull()

        let status = 200
        const site = Bun.serve({
            port: 0,
            hostname: '127.0.0.1',
            fetch: () =>
                new Response(KILN('#27566b'), {
                    status,
                    headers: { 'content-type': 'text/html' },
                }),
        })
        cleanups.push(() => site.stop(true))
        const home = `http://127.0.0.1:${site.port}/`
        setUrl(w.db, w.app, home)
        typeUrl(w.db, w.app, home)
        expect((await projectOf(api, w.app.id)).pages).toBeNull()
        await pictureApps(w.env)
        const { pages, tried } = await projectOf(api, w.app.id)
        expect(pages).toMatchObject({
            address: home,
            takenAt: w.clock.at.toISOString(),
        })
        expect(kept(w, pages?.phone)).toBe(true)
        expect(kept(w, pages?.computer)).toBe(true)
        expect(tried).toEqual({
            at: w.clock.at.toISOString(),
            ok: true,
            items: [
                { text: 'Your first page opened', ok: true },
                { text: 'The checks your app came with passed', ok: true },
            ],
        })

        status = 502
        w.clock.at = new Date(w.clock.at.getTime() + 25 * 3_600_000)
        await pictureApps(w.env)
        expect((await projectOf(api, w.app.id)).tried).toMatchObject({
            ok: false,
            items: [{ text: 'Your first page did not open', ok: false }],
        })
        // The last picture that was taken stays.
        expect((await projectOf(api, w.app.id)).pages).toEqual(pages)

        setUrl(w.db, w.app, 'https://elsewhere.example')
        expect((await projectOf(api, w.app.id)).pages).toBeNull()
    },
    240_000,
)

test('a change pictured before places were kept has no place', async () => {
    const w = await shop()
    const api = { ...w.env, version: '' } as Parameters<typeof changeOf>[0]
    const id = createRequest(w.db, w.app.id, 'Change it', w.clock.at)
    const picture = () => keepPicture(w.env.home, Buffer.from('page'), true)
    const [beforePicture, afterPicture] = [picture(), picture()]
    patchChange(w.db, id, { beforePicture, afterPicture })
    expect((await changeOf(api, id)).place).toBeNull()

    // A record beside the picture that holds no piece.
    writeFileSync(
        join(w.env.home, 'pictures', `${stemOf(afterPicture)}.json`),
        JSON.stringify({ phone: 'a.png', computer: 'b.png', address: 'c' }),
    )
    expect((await changeOf(api, id)).place).toBeNull()
})
