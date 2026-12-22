import { afterEach, expect, test } from 'bun:test'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { changeOf } from '../src/api/change.ts'
import { createRequest, getChange } from '../src/core/changes.ts'
import { realCtx } from '../src/core/ctx.ts'
import { listApps, setUrl, typeUrl } from '../src/core/registry.ts'
import { attemptFix } from '../src/fix/index.ts'
import { sandboxAvailable } from '../src/fix/sandbox.ts'
import { pictureApps } from '../src/fix/pictures.ts'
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

async function shop(): Promise<World> {
    const w = await makeWorld({
        detectors: [],
        config: '',
        files: {
            'package.json':
                '{"name":"shop","scripts":{"start":"bun server.js"}}',
            'server.js': SERVER,
            'page.html': '<h1>Shop</h1>\n',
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
        expect([shown.before, shown.after]).toEqual([null, null])
        expect(shown.proof).toEndWith('Nothing you can see has changed.')

        w.env.browser = null
        const blind = await build(w, edit('page.html', '<h1>Blind</h1>\n'))
        expect(getChange(w.db, blind)).toMatchObject({
            afterPicture: null,
            failure: null,
        })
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
