import { afterEach, expect, test } from 'bun:test'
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
import { type Sighted, newDoubt, unlike } from '../src/fix/sight.ts'
import { type World, makeWorld } from './fixkit.ts'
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
    shown: { text, parts: 0, errors: [] },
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
        page(MENU, { shown: { text: MENU, parts: 0, errors } })
    expect(seen(raises('one'), raises('one'))).toBeNull()
    expect(seen(raises('one', 'two'), raises('one'))).toContain('fails')

    const picture = (parts: number) =>
        page('', { shown: { text: '', parts, errors: [] } })
    expect(seen(picture(3), picture(4))).toBeNull()
    expect(seen(picture(0), picture(4))).toContain('blank')
    expect(seen(page(''), page(''))).toBeNull()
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
