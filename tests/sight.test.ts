import { afterEach, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { changeOf } from '../src/api/change.ts'
import type { Change } from '../src/api/product.ts'
import { isPlain } from '../src/api/sentences.ts'
import { createRequest } from '../src/core/changes.ts'
import { realCtx } from '../src/core/ctx.ts'
import { setIntent } from '../src/core/finding.ts'
import { setFocus, setFreedom } from '../src/core/registry.ts'
import type { FixEnv } from '../src/fix/env.ts'
import { attemptFix, processIntent } from '../src/fix/index.ts'
import { giveUpIntent } from '../src/fix/intents.ts'
import { findBrowser } from '../src/fix/look.ts'
import { sandboxAvailable } from '../src/fix/sandbox.ts'
import { type Sighted, lostFiles, newDoubt, unlike } from '../src/fix/sight.ts'
import { changedIn, wentFlat } from '../src/api/png.ts'
import { drawn } from './drawn.ts'
import { type World, makeWorld } from './fixkit.ts'
import { PAGE_CASES, type PageCase } from './pages.ts'
import { makeRepo } from './kit.ts'
import { scriptedEngine } from './scripted-engine.ts'

const sandboxed = test.skipIf(
    !(await sandboxAvailable(realCtx({ quiet: true }))),
)
const inBrowser = sandboxed.skipIf(!findBrowser({} as FixEnv))

let world: World | null = null
afterEach(() => {
    world?.cleanup()
    world = null
})

const page = (text: string, more: Partial<Sighted> = {}): Sighted => ({
    status: 200,
    opens: true,
    served: { text, parts: 0 },
    shown: { text, parts: 0, errors: [], missing: [] },
    ...more,
})
const MENU =
    'The bakery. Tart 4.50, bread 2.00, cake 12.00. Open from seven to noon.'
const seen = (now: Sighted, was: Sighted | null = page(MENU)) =>
    unlike(was, now, 'Its first page')

test('a page that shows less than before is told from one that says something else', () => {
    expect(seen(page(MENU))).toBeNull()
    expect(seen(page(MENU.replace('4.50', '5.50')))).toBeNull()
    expect(
        seen(page('We moved to the square, with the same oven and bread.')),
    ).toBeNull()
    expect(seen(page(`${MENU} We teach what a TypeError: is.`))).toBeNull()

    expect(seen(page(' \n'))).toContain('blank')
    expect(seen(page('The bakery'))).toContain('lost most of its text')
    expect(
        seen(page("TypeError: undefined is not an object (evaluating 'a.b')")),
    ).toContain('shows an error')
    expect(seen(page('Login', { status: 401 }))).toContain('login')

    const raises = (...errors: string[]) =>
        page(MENU, { shown: { text: MENU, parts: 0, errors, missing: [] } })
    expect(seen(raises('one'), raises('one'))).toBeNull()
    expect(seen(raises('one', 'two'), raises('one'))).toContain('fails')

    expect(seen(page('Error: ENOENT: no such file at open'))).toContain(
        'shows an error',
    )
    expect(seen(page(`${MENU} Print error: call us.`), null)).toBeNull()

    const picture = (parts: number) =>
        page('', { shown: { text: '', parts, errors: [], missing: [] } })
    expect(seen(picture(3), picture(4))).toBeNull()
    expect(seen(picture(0), picture(4))).toContain('blank')
    expect(seen(page(''), page(''))).toBeNull()
})

const read = (
    unread: number,
    dark: number | null = null,
    more: Partial<Sighted> = {},
): Sighted =>
    page(MENU, {
        shown: {
            text: MENU,
            parts: 0,
            errors: [],
            missing: [],
            read: {
                light: { letters: 100, unread },
                dark: dark === null ? null : { letters: 100, unread: dark },
            },
        },
        ...more,
    })

test('only the text that can no longer be read is told, and with nothing before only a page mostly unreadable', () => {
    const some = 'Some of the text on its first page can no longer be read'
    expect(seen(read(30), read(30))).toBeNull()
    expect(seen(read(33), read(30))).toBeNull()
    expect(seen(read(34), read(30))).toBe(`${some}.`)
    expect(seen(read(0), read(30))).toBeNull()

    expect(seen(read(0, 40), read(0))).toBe(`${some} in dark mode.`)
    expect(seen(read(0, 40), read(0, 40))).toBeNull()
    expect(seen(read(20, 20), read(20))).toBeNull()
    expect(seen(read(0), read(0, 40))).toBeNull()

    expect(seen(read(50), null)).toBeNull()
    expect(seen(read(60), null)).toBe(
        'Most of the text on its first page cannot be read.',
    )
    expect(seen(read(0, 60), null)).toContain('cannot be read in dark mode')
    expect(seen(read(60), page(MENU, { opens: false }))).toContain('Most of')
    expect(seen(read(60), page(MENU))).toBeNull()
})

const missed = (whole: Sighted): Sighted => ({
    ...whole,
    shown: whole.shown && {
        ...whole.shown,
        read: whole.shown.read && { ...whole.shown.read, darkMissed: true },
    },
})
const unmeasured = page(MENU, {
    shown: { text: MENU, parts: 0, errors: [], missing: [], read: null },
})

test('a reading that failed takes nothing from the one that did not', () => {
    const some = 'Some of the text on its first page can no longer be read.'
    const most = 'Most of the text on its first page cannot be read'
    expect(seen(missed(read(34)), read(30, 0))).toBe(some)
    expect(seen(read(34), missed(read(30)))).toBe(some)
    expect(seen(read(0, 60), missed(read(0)))).toBe(`${most} in dark mode.`)
    expect(seen(read(0, 40), missed(read(0)))).toBeNull()
    expect(seen(read(60), unmeasured)).toBe(`${most}.`)
    expect(seen(read(40), unmeasured)).toBeNull()
})

const asking = (...missing: string[]) =>
    page(MENU, { shown: { text: MENU, parts: 0, errors: [], missing } })

test('a file of the page that is no longer found is named, unless it was missing before', () => {
    expect(seen(asking('/js/reveal.js'))).toBe(
        'Its first page asks for reveal.js, not found in the app.',
    )
    expect(seen(asking('/a.css', '/b.js', '/c.js'))).toContain(
        'a.css and 2 other files',
    )
    expect(seen(asking('/a.png'), asking('/a.png'))).toBeNull()
    expect(
        seen(asking('/a-BX3fa91c.png'), asking('/a-Dk20zzQ1.png')),
    ).toBeNull()
    expect(seen(asking('/a.png', '/b.png'), asking('/a.png'))).toContain(
        'b.png',
    )
    expect(seen(asking('/%3Cb%3E run this'))).toContain('one of its files')
    expect(seen(asking('/a.css'), page(MENU, { shown: null }))).toBeNull()
})

const drawing = (width: number, height: number) =>
    drawn([{ x: 20, y: 20, width, height, color: [90, 40, 20] }])

test('a page gone nearly flat is blank, whatever its words', () => {
    expect(wentFlat(drawing(300, 200), drawn([]))).toBe(true)
    expect(wentFlat(drawing(300, 200), drawing(10, 10))).toBe(true)
    expect(wentFlat(drawing(300, 200), drawing(60, 20))).toBe(false)
    expect(wentFlat(drawn([]), drawn([]))).toBe(false)
    expect(wentFlat(drawing(20, 10), drawing(10, 10))).toBe(false)
    expect(unlike(page(MENU), page(MENU), 'Its first page', true)).toContain(
        'blank',
    )
})

test('without a browser on one side, what was served is compared on both', () => {
    const served = (text: string) => page(text, { shown: null })
    expect(seen(served(MENU), served(MENU))).toBeNull()
    expect(seen(served(''), served(MENU))).toContain('blank')
    expect(
        seen(page(MENU, { served: { text: '', parts: 0 } }), served(MENU)),
    ).toContain('blank')
})

test('an app that did not open before still has to show something', () => {
    expect(seen(page(MENU), null)).toBeNull()
    expect(seen(page(''), null)).toContain('blank')
    expect(seen(page('Internal Server Error'), null)).toContain('error')
})

const look = (ok: boolean, level?: 'not-run') => [
    {
        name: 'start:look',
        ok,
        detail: 'x',
        durationMs: 0,
        ...(level ? { level } : {}),
    },
]

test('what was agreed to is asked again only when the page shows less since', () => {
    expect(newDoubt(look(true), look(true))).toBeNull()
    expect(newDoubt(look(true), look(false))).toBe('x')
    expect(newDoubt(look(false), look(false))).toBeNull()
    expect(newDoubt(look(true), look(true, 'not-run'))).toBe('x')
    expect(newDoubt([], look(true, 'not-run'))).toBeNull()
    expect(newDoubt(look(true, 'not-run'), look(false))).toBe('x')
    expect(newDoubt(look(true, 'not-run'), look(true, 'not-run'))).toBeNull()
})

test('a page that was seen and is not opened again is a doubt', () => {
    expect(newDoubt(look(true), [])).toContain('could not be seen')
    expect(newDoubt(look(false), [])).toContain('could not be seen')
    expect(newDoubt(look(true, 'not-run'), [])).toBeNull()
    expect(newDoubt([], [])).toBeNull()
})

test('a yes despite one doubt does not cover another', () => {
    const told = (now: Sighted) => [
        { name: 'start:look', ok: false, detail: seen(now)!, durationMs: 0 },
    ]
    const pale = told(asking('/js/reveal-BX3fa91c.js'))
    expect(newDoubt(pale, told(page('')))).toContain('blank')
    expect(newDoubt(pale, look(true, 'not-run'))).toBe('x')
    expect(newDoubt(pale, look(true))).toBeNull()
    expect(newDoubt(pale, told(asking('/js/reveal-Dk20zzQ1.js')))).toBeNull()
    expect(newDoubt(pale, told(asking('/js/menu.js')))).toContain('menu.js')
})

test('a yes covers the same missing files, in any order, and no other one', () => {
    const lost = (...paths: string[]) => [
        {
            name: 'start:look',
            ok: false,
            detail: seen(asking(...paths)) as string,
            durationMs: 0,
            lost: lostFiles(page(MENU), asking(...paths)),
        },
    ]
    const doubt = (before: string[], now: string[]) =>
        newDoubt(lost(...before), lost(...now))
    expect(doubt(['/a.css', '/b.js'], ['/b.js', '/a.css'])).toBeNull()
    expect(doubt(['/a.css', '/b.js'], ['/a.css', '/c.js'])).not.toBeNull()
    expect(
        doubt(['/icon-Croissant.png'], ['/icon-Breakfast.png']),
    ).not.toBeNull()
    expect(
        doubt(['/step-2-checkout.js'], ['/step-3-delivery.js']),
    ).not.toBeNull()
    expect(doubt(['/a-B-x3f_aQ.js'], ['/a-Zk-9sTq1.js'])).toBeNull()
})

const say = (detail: string) => [
    { name: 'start:look', ok: false, detail, durationMs: 0 },
]

test('a yes despite one doubt does not cover a second one told beside it', () => {
    const [pale, blank] = [
        'Some of the text on the page it changes can no longer be read.',
        'Its first page opens, but it is blank.',
    ] as const
    expect(newDoubt(say(pale), say(`${pale} ${blank}`))).toContain('blank')
    expect(newDoubt(say(`${pale} ${blank}`), say(pale))).toBeNull()
    const unread = (errors: string[]) =>
        page(MENU, {
            shown: {
                text: MENU,
                parts: 0,
                errors,
                missing: [],
                read: { light: { letters: 60, unread: 20 }, dark: null },
            },
        })
    const legible = page(MENU, {
        shown: {
            text: MENU,
            parts: 0,
            errors: [],
            missing: [],
            read: { light: { letters: 60, unread: 0 }, dark: null },
        },
    })
    const both = seen(unread(['a is undefined']), legible)
    expect(both).toContain('can no longer be read')
    expect(both).toContain('fails as it opens')
})

const html = (body: string): string =>
    `<!doctype html><html><head><title>TEST shop</title></head><body>${body}</body></html>\n`
const SHOP = `<h1>The bakery</h1><p>Fresh bread every morning, baked in the old oven.</p><p>Open from seven to noon.</p>`
const SERVER = `Bun.serve({ port: Number(process.env.PORT ?? 3000), fetch: async (r) => {
  const file = Bun.file(new URL(r.url).pathname === '/about' ? 'about.html' : 'page.html')
  return (await file.exists()) ? new Response(await file.text(), { headers: { 'content-type': 'text/html' } }) : new Response('no', { status: 404 })
} })
`

// Empty, they leave the app without a check of its own.
const NO_CHECKS = { 'tests/a.test.js': '', 'bunfig.toml': '' }

async function shop(
    checks: Record<string, string> = NO_CHECKS,
): Promise<World> {
    const w = (world = await makeWorld({
        detectors: [],
        config: '',
        files: {
            'package.json':
                '{"name":"shop","scripts":{"start":"bun server.js"}}',
            'server.js': SERVER,
            'page.html': html(SHOP),
            'about.html': html('<p>We bake since 1950, near the river.</p>'),
            ...checks,
        },
    }))
    w.env.sandbox = undefined
    w.env.allowUnsandboxed = undefined
    w.app = setFocus(w.db, w.ctx, w.app, 'build')
    w.app = setFreedom(w.db, w.ctx, w.app, 'everything')
    return w
}

async function change(
    w: World,
    files: Record<string, string>,
    where = '/',
): Promise<{ status: string; told: Change }> {
    w.env.engine = scriptedEngine(async (_, hand) => {
        for (const [path, content] of Object.entries(files))
            await hand('write', { path, content })
        return { page: where }
    })
    const id = createRequest(w.db, w.app.id, 'Change the page', w.clock.at)
    const { status } = await attemptFix(w.env, id)
    const told = await changeOf(
        { ...w.env, version: '', configDir: w.env.configDir },
        id,
    )
    if (told.seen) expect(isPlain(told.seen)).toBe(true)
    return { status, told }
}

inBrowser(
    'a page now blank, in error or failing does not go online alone',
    async () => {
        const w = await shop()
        const before = w.online('page.html')
        for (const [body, words] of [
            ['', 'blank'],
            [
                '<script>document.body.textContent = "TypeError: a is undefined"</script>',
                'shows an error',
            ],
            [`${SHOP}<script>nothingHere()</script>`, 'fails as it opens'],
        ] as const) {
            const { status, told } = await change(w, {
                'page.html': html(body),
            })
            expect(status).toBe('proposed')
            expect(told.seen).toContain(words)
            expect(told.failure?.sentence).toBe(
                'It did not go online by itself: its page needs your eyes first.',
            )
            expect(told.proof ?? '').not.toContain('opens')
        }
        expect(w.online('page.html')).toBe(before)
    },
    120_000,
)

inBrowser(
    'a page whose words were asked to change goes online alone',
    async () => {
        const w = await shop()
        const moved = html(
            '<h1>We moved</h1><p>The shop is now on the main square, beside the fountain, with the same oven.</p>',
        )
        const { status, told } = await change(w, { 'page.html': moved })
        expect(told.seen).toBeNull()
        expect(status).toBe('merged')
        expect(w.online('page.html')).toBe(moved.trim())
    },
    120_000,
)

inBrowser(
    'the first page is looked at too when the change is seen on another',
    async () => {
        const w = await shop()
        const about = html('<p>We bake since 1948, near the old river.</p>')
        const { status, told } = await change(
            w,
            { 'about.html': about, 'page.html': html('') },
            '/about',
        )
        expect(status).toBe('proposed')
        expect(told.seen).toStartWith('Its first page had something')
        const other = await change(w, { 'about.html': html('') }, '/about')
        expect(other.told.seen).toStartWith('The page it changes had something')
        const fine = await change(w, { 'about.html': about }, '/about')
        expect(fine.status).toBe('merged')
    },
    120_000,
)

inBrowser(
    'a first page that could not be measured is not taken for good when the change is seen on another',
    async () => {
        const w = await bakery({
            ...NO_CHECKS,
            'package.json':
                '{"name":"shop","scripts":{"start":"bun server.js"}}',
            'server.js': SERVER,
            // The name of the field hides from any script what a form answers.
            'page.html': html(
                `${SHOP}<form>Your name <input name="getBoundingClientRect"></form>`,
            ),
            'about.html': html('<p>We bake since 1950, near the river.</p>'),
        })
        const { status, told } = await change(
            w,
            {
                'about.html': html(
                    '<p>We bake since 1948, near the river.</p>',
                ),
            },
            '/about',
        )
        expect(told.seen).toContain('could not be seen')
        expect(status).toBe('proposed')
    },
    120_000,
)

inBrowser(
    'an app with checks of its own that pass is looked at as well',
    async () => {
        const w = await shop({})
        const { status, told } = await change(w, { 'page.html': html('') })
        expect(status).toBe('proposed')
        expect(told.seen).toContain('blank')
        expect(told.technical.checks).toContainEqual({
            name: "The app's own checks pass",
            result: 'yes',
        })
    },
    120_000,
)

sandboxed(
    'without a browser the page is said not to have been seen, and the change waits',
    async () => {
        const w = await shop()
        w.env.browser = null
        const same = await change(w, { 'notes.txt': 'one\n' })
        expect(same.status).toBe('proposed')
        expect(same.told.seen).toContain('was not seen')
        const blank = await change(w, { 'page.html': html('') })
        expect(blank.status).toBe('proposed')
        expect(blank.told.seen).toContain('blank')
        world?.cleanup()

        const checked = await shop({})
        checked.env.browser = null
        const sent = await change(checked, { 'notes.txt': 'one\n' })
        expect(sent.status).toBe('merged')
        expect(sent.told.seen).toContain('was not seen')
    },
    120_000,
)

async function bakery(
    app: PageCase['app'],
    checks: Record<string, string> = NO_CHECKS,
): Promise<World> {
    const w = (world = await makeWorld({
        detectors: [],
        config: '',
        files: { ...app, ...checks },
    }))
    w.env.sandbox = undefined
    w.env.allowUnsandboxed = undefined
    w.app = setFocus(w.db, w.ctx, w.app, 'build')
    w.app = setFreedom(w.db, w.ctx, w.app, 'everything')
    return w
}

for (const { name, app, edits, seen: words } of PAGE_CASES)
    inBrowser(
        `${name}: ${words ? 'waits, and says what was seen' : 'goes online alone'}`,
        async () => {
            const w = await bakery(app)
            const { status, told } = await change(w, edits)
            if (words) expect(told.seen).toContain(words)
            else expect(told.seen).toBeNull()
            expect(status).toBe(words ? 'proposed' : 'merged')
        },
        60_000,
    )

inBrowser(
    'a page that starts invisible waits when the checks of the app pass too',
    async () => {
        const { app, edits } = PAGE_CASES.find(
            ({ name }) => name === 'starts-invisible',
        ) as PageCase
        const w = await bakery(app, {
            ...NO_CHECKS,
            'package.json':
                '{"name":"bakery","scripts":{"test":"node --test"}}',
            'menu.test.js': "require('node:test').test('menu', () => {})\n",
        })
        const { status, told } = await change(w, edits)
        expect(status).toBe('proposed')
        expect(told.seen).toContain('blank')
        expect(told.technical.checks).toContainEqual({
            name: "The app's own checks pass",
            result: 'yes',
        })
    },
    60_000,
)

inBrowser(
    'text lost in the light is told even when the dark mode could not be read',
    async () => {
        // In the dark only, the name of the field sends the measure round in circles.
        const form = (color: string) =>
            html(
                `<style>p{color:${color}}@media (prefers-color-scheme:dark){form{position:absolute}}</style>${SHOP}<form>Your name <input name="offsetParent"></form>`,
            )
        const w = await bakery({
            ...NO_CHECKS,
            'package.json':
                '{"name":"shop","scripts":{"start":"bun server.js"}}',
            'server.js': SERVER,
            'page.html': form('#222'),
        })
        const same = await change(w, { 'page.html': form('#333') })
        expect(same.told.seen).toContain('could not be seen')
        const lost = await change(w, { 'page.html': form('#fff') })
        expect(lost.told.seen).toContain('can no longer be read')
        expect(lost.status).toBe('proposed')
    },
    120_000,
)

const winter = (w: World): void => {
    const other = makeRepo({ name: 'other' })
    const remote = w.repo.remotePath as string
    other.git('fetch', '-q', remote, 'main')
    other.git('reset', '-q', '--hard', 'FETCH_HEAD')
    other.commit('feat: winter', {
        'page.html': html(`<h1>Winter hours</h1>${SHOP}`),
    })
    other.git('push', '-q', remote, 'HEAD:main')
    other.cleanup()
}
const HIDES_WINTER = SERVER.replace(
    'await file.text()',
    "(await file.text()).replace(/<p>Closed[^]*/, '').replace(/<h1>Winter[^]*/, '')",
)

inBrowser(
    'what the page shows once the app moved under the work is kept with the change',
    async () => {
        const w = await shop()
        w.env.engine = scriptedEngine(async (_, hand) => {
            await hand('write', { path: 'server.js', content: HIDES_WINTER })
            winter(w)
            return { page: '/' }
        })
        const id = createRequest(w.db, w.app.id, 'Change the page', w.clock.at)
        expect((await attemptFix(w.env, id)).status).toBe('proposed')
        const env = { ...w.env, version: '', configDir: w.env.configDir }
        expect((await changeOf(env, id)).seen).toContain('blank')
        setIntent(w.db, id, 'approve', { actor: 'user', now: w.clock.at })
        giveUpIntent(w.env, await processIntent(w.env, id))
        expect((await changeOf(env, id)).state).toBe('online')
    },
    120_000,
)

inBrowser(
    'a page that shows less once the app has moved is asked about again, once',
    async () => {
        const w = await shop()
        w.app = setFreedom(w.db, w.ctx, w.app, 'ask')
        const { told } = await change(w, { 'server.js': HIDES_WINTER })
        expect(told.seen).toBeNull()
        winter(w)

        const yes = async () => {
            setIntent(w.db, told.id, 'approve', {
                actor: 'user',
                now: w.clock.at,
            })
            giveUpIntent(w.env, await processIntent(w.env, told.id))
            return await changeOf(
                { ...w.env, version: '', configDir: w.env.configDir },
                told.id,
            )
        }
        const asked = await yes()
        expect(asked.state).toBe('ready')
        expect(asked.failure?.sentence).toStartWith('Your app changed since')
        expect(asked.seen).toContain('blank')
        expect((await yes()).state).toBe('online')
    },
    120_000,
)

const styled = (css: string): string => html(`<style>${css}</style>${SHOP}`)
const dark = (css: string): string =>
    `@media (prefers-color-scheme:dark){${css}}`

inBrowser(
    'a doubt about the dark mode is shown by the two pictures in the dark',
    async () => {
        for (const before of [
            '',
            dark('body{background:#101010;color:#eee}'),
        ]) {
            const w = await bakery({
                ...NO_CHECKS,
                'package.json':
                    '{"name":"shop","scripts":{"start":"bun server.js"}}',
                'server.js': SERVER,
                'page.html': styled(before),
            })
            const broken =
                before ? 'body{color:#141414}' : 'body{color:#f7f1e3}'
            const { told } = await change(w, {
                'page.html': styled(`${before}${dark(broken)}`),
            })
            expect(told.seen).toContain('dark mode')
            const [was, is] = [told.before, told.after].map((url) =>
                readFileSync(join(w.env.home, 'pictures', basename(url ?? ''))),
            ) as [Buffer, Buffer]
            const changed = changedIn(was, is)
            if (!changed || changed === 'same')
                throw new Error('the two pictures are the same')
            // Text alone differs: a light picture beside a dark one would differ all over.
            if (before)
                expect(changed.box.width).toBeLessThan(changed.width * 0.9)
            world?.cleanup()
        }
    },
    120_000,
)

inBrowser(
    'a yes for a doubt on one page does not cover the first page gone blank since',
    async () => {
        const w = await shop()
        w.app = setFreedom(w.db, w.ctx, w.app, 'ask')
        const { told } = await change(
            w,
            {
                'server.js': SERVER.replace(
                    'await file.text()',
                    "(await file.text()).replace(/<h1>Winter[^]*/, '')",
                ),
                'about.html': html('<p>Since 1950.</p>'),
            },
            '/about',
        )
        expect(told.seen).toContain('lost most of its text')
        const other = makeRepo({ name: 'other' })
        const remote = w.repo.remotePath as string
        other.git('fetch', '-q', remote, 'main')
        other.git('reset', '-q', '--hard', 'FETCH_HEAD')
        other.commit('feat: winter', {
            'page.html': html(`<h1>Winter hours</h1>${SHOP}`),
        })
        other.git('push', '-q', remote, 'HEAD:main')
        other.cleanup()
        setIntent(w.db, told.id, 'approve', { actor: 'user', now: w.clock.at })
        await processIntent(w.env, told.id)
        const now = await changeOf(
            { ...w.env, version: '', configDir: w.env.configDir },
            told.id,
        )
        expect(w.online('about.html')).toContain('near the river')
        expect(now.seen).toContain('blank')
    },
    120_000,
)

inBrowser(
    'a page the browser can no longer load waits when the checks of the app pass too',
    async () => {
        const w = await bakery({
            ...NO_CHECKS,
            'package.json':
                '{"name":"shop","scripts":{"start":"bun server.js","test":"node --test"}}',
            'menu.test.js': "require('node:test').test('menu', () => {})\n",
            'server.js': SERVER,
            'page.html': html(SHOP),
        })
        const { status, told } = await change(w, {
            'server.js': SERVER.replace(
                'fetch: async (r) => {',
                "fetch: async (r) => { if (r.headers.get('user-agent').includes('Chrome')) return Response.redirect('http://127.0.0.1:1/');",
            ),
        })
        expect(told.seen).toContain('no longer opens in a browser')
        expect(status).toBe('proposed')
    },
    60_000,
)

test('a page the change adds that the browser cannot open waits for a yes, unless it sends to a sign-in', () => {
    const shut = page('', { shown: null, refused: true })
    const added = (now: Sighted) => unlike(null, now, 'The page it changes')
    expect(added(shut)).toContain('does not open in a browser')
    expect(added({ ...shut, sentTo: 'http://127.0.0.1:1/login' })).toContain(
        'does not open',
    )
    for (const sentTo of [
        'https://accounts.google.com/o/oauth2/v2/auth?client_id=x',
        'https://github.com/login/oauth/authorize',
    ])
        expect(added({ ...shut, sentTo })).not.toContain('does not open')
})

inBrowser(
    'a change adding a page the browser cannot open does not go online alone',
    async () => {
        // A shop that has no page at /new before the change.
        const before = SERVER.replace(
            'const file',
            "if (new URL(r.url).pathname === '/new') return new Response('no', { status: 404 })\n  const file",
        )
        const w = await shop({ ...NO_CHECKS, 'server.js': before })
        const kept = w.online('server.js')
        const { status, told } = await change(
            w,
            {
                'server.js': before.replace(
                    "return new Response('no', { status: 404 })",
                    "return Response.redirect('http://127.0.0.1:1/')",
                ),
            },
            '/new',
        )
        expect(status).toBe('proposed')
        expect(told.seen).toContain('does not open in a browser')
        expect(w.online('server.js')).toBe(kept)
    },
    120_000,
)
