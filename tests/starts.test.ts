import { afterEach, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { actOnProject } from '../src/api/actions.ts'
import { changeOf } from '../src/api/change.ts'
import { projectOf } from '../src/api/home.ts'
import { createRequest } from '../src/core/changes.ts'
import { realCtx } from '../src/core/ctx.ts'
import { setFocus, setFreedom } from '../src/core/registry.ts'
import type { Freedom } from '../src/core/types.ts'
import { lookAtChecks } from '../src/fix/checks.ts'
import { attemptFix, processIntent } from '../src/fix/index.ts'
import { setIntent } from '../src/core/finding.ts'
import { findBrowser, look, startOf } from '../src/fix/look.ts'
import type { FixEnv } from '../src/fix/env.ts'
import { sandboxAvailable } from '../src/fix/sandbox.ts'
import { START_DETECTOR, checkStarts } from '../src/fix/starts.ts'
import { type World, makeWorld } from './fixkit.ts'
import { scriptedEngine } from './scripted-engine.ts'

const sandboxed = test.skipIf(
    !(await sandboxAvailable(realCtx({ quiet: true }))),
)

const cleanups: (() => unknown)[] = []
afterEach(async () => {
    for (const clean of cleanups.splice(0).toReversed()) await clean()
})

const SERVER = `Bun.serve({ port: Number(process.env.PORT ?? 3000),
  fetch: () => new Response('<h1>Shop</h1>', { headers: { 'content-type': 'text/html' } }) })
`
const NEEDS = `const key = process.env.SHOP_API_KEY
if (!key) throw new Error('SHOP_API_KEY is not set')
console.log('key', key)
${SERVER}`

const write = (content: string) =>
    scriptedEngine(async (_, hand) => {
        await hand('write', { path: 'server.js', content })
        return {}
    })

async function shop(
    server: string,
    files: Record<string, string> = {},
): Promise<World> {
    const w = await makeWorld({
        detectors: [],
        config: '',
        files: {
            'package.json':
                '{"name":"shop","scripts":{"start":"bun server.js"}}',
            'server.js': server,
            ...files,
        },
    })
    cleanups.push(() => w.cleanup())
    w.env.sandbox = undefined
    w.env.allowUnsandboxed = undefined
    w.app = setFocus(w.db, w.ctx, w.app, 'maintain')
    w.app = setFreedom(w.db, w.ctx, w.app, 'ask')
    w.env.engine = scriptedEngine(() => ({}))
    return w
}

const api = (w: World) =>
    ({ ...w.env, version: '1' }) as unknown as Parameters<typeof changeOf>[0]

const found = (w: World): { id: string; state: string }[] =>
    w.db
        .query<{ id: string; state: string }, [string]>(
            'SELECT id, state FROM findings WHERE detector = ?',
        )
        .all(START_DETECTOR)

sandboxed(
    'an app that does not start is said on its line and repaired until it does',
    async () => {
        const w = await shop(`${SERVER}}}}`)
        await checkStarts(w.env)
        const [finding] = found(w)
        expect(finding?.state).toBe('open')
        const line = async () => (await projectOf(api(w), w.app.id)).line
        expect(await line()).toBe(
            'It does not start: there is a mistake in its code.',
        )

        w.env.engine = write(`${SERVER}// still broken\n}}`)
        expect((await attemptFix(w.env, finding!.id)).status).not.toBe(
            'proposed',
        )

        w.env.engine = write(SERVER)
        setIntent(w.db, finding!.id, 'fix', { actor: 'user', now: w.clock.at })
        expect((await processIntent(w.env, finding!.id)).attempt).toBe(
            'proposed',
        )
        const change = await changeOf(api(w), finding!.id)
        expect(change.proof).toContain('the app opens')
        setIntent(w.db, finding!.id, 'approve', {
            actor: 'user',
            now: w.clock.at,
        })
        await processIntent(w.env, finding!.id)
        w.clock.at = new Date(w.clock.at.getTime() + 2 * 60 * 60_000)
        await checkStarts(w.env)
        expect(await line()).not.toStartWith('It does not start')
    },
    60_000,
)

sandboxed(
    'a missing setting is named, changes are still offered, and its value stays here',
    async () => {
        const w = await shop(NEEDS)
        await checkStarts(w.env)
        expect(found(w)).toEqual([])
        const project = await projectOf(api(w), w.app.id)
        expect(project.needsSetting).toBe('SHOP_API_KEY')
        expect(project.line).toBe(
            "It cannot start until SHOP_API_KEY is set, which you can add on the app's page.",
        )

        const prompts: string[] = []
        w.env.engine = scriptedEngine(async (request, hand) => {
            prompts.push(JSON.stringify(request))
            await hand('write', { path: 'about.html', content: 'about\n' })
            prompts.push(await hand('run', { command: 'env' }))
            return {}
        })
        const id = createRequest(w.db, w.app.id, 'Add a page', w.clock.at)
        expect((await attemptFix(w.env, id)).status).toBe('proposed')
        expect((await changeOf(api(w), id)).seen).toBe(
            "It could not be opened to be looked at until SHOP_API_KEY is set, which you can add on the app's page.",
        )

        const value = 'sk-test-very-secret-1234'
        await actOnProject(api(w), w.app.id, 'setting', {
            name: 'SHOP_API_KEY',
            value,
        })
        await checkStarts(w.env)
        const after = await projectOf(api(w), w.app.id)
        expect(after.needsSetting).toBeNull()
        expect(after.settings).toEqual(['SHOP_API_KEY'])
        expect(after.line).not.toStartWith('It cannot start')

        const second = createRequest(w.db, w.app.id, 'Another', w.clock.at)
        expect((await attemptFix(w.env, second)).status).toBe('proposed')
        const change = await changeOf(api(w), second)
        expect(change.seen).toBeNull()
        expect(JSON.stringify([prompts, change])).not.toContain(value)
        expect(
            readFileSync(
                join(w.env.home, 'settings', `${w.app.id}.json`),
                'utf8',
            ),
        ).toContain(value)
    },
    60_000,
)

sandboxed(
    'what is opened is the commit: a new vendored file is in it, what a build writes is not',
    async () => {
        const w = await shop(SERVER, {
            'package.json':
                '{"name":"shop","scripts":{"start":"bun server.js","build":"mkdir -p dist && echo built > dist/page.txt"}}',
        })
        w.env.engine = scriptedEngine(async (_, hand) => {
            await hand('write', {
                path: 'vendor/helper.js',
                content: 'module.exports = 1\n',
            })
            await hand('run', { command: 'bun run build' })
            await hand('write', {
                path: 'server.js',
                content: `require('./vendor/helper.js')\nrequire('node:fs').readFileSync('dist/page.txt')\n${SERVER}`,
            })
            return {}
        })
        const id = createRequest(w.db, w.app.id, 'Add a helper', w.clock.at)
        expect((await attemptFix(w.env, id)).status).toBe('proposed')
        const change = await changeOf(api(w), id)
        expect(change.proof).toContain('opens')
        expect(change.technical.files.map((file) => file.path)).toEqual([
            'server.js',
            'vendor/helper.js',
        ])
    },
    60_000,
)

const LEAKS = `const key = process.env.SHOP_API_KEY ?? ''
console.log('using key ' + key, Buffer.from(key).toString('hex'), encodeURIComponent(key))
process.exit(1)
`

sandboxed(
    'what an app prints while it holds a setting reaches neither the AI nor the record',
    async () => {
        const value = 'sk-test/very secret+1234'
        const shapes = [
            value,
            Buffer.from(value).toString('hex'),
            encodeURIComponent(value),
        ]
        const clean = (text: string): void => {
            for (const shape of shapes) expect(text).not.toContain(shape)
        }
        const w = await shop(NEEDS)
        await actOnProject(api(w), w.app.id, 'setting', {
            name: 'SHOP_API_KEY',
            value,
        })
        const prompts: string[] = []
        w.env.engine = scriptedEngine(async (request, hand) => {
            prompts.push(JSON.stringify(request))
            await hand('write', { path: 'server.js', content: LEAKS })
            return {}
        })
        const id = createRequest(w.db, w.app.id, 'Log the key', w.clock.at)
        expect((await attemptFix(w.env, id)).status).toBe('failed_gate')
        expect(prompts.length).toBeGreaterThan(1)
        expect(prompts.at(-1)).toContain('does not start any more')
        clean(prompts.join())
        clean(JSON.stringify(await changeOf(api(w), id)))
        clean(w.db.serialize().toString())

        const broken = await shop(LEAKS)
        await actOnProject(api(broken), broken.app.id, 'setting', {
            name: 'SHOP_API_KEY',
            value,
        })
        await checkStarts(broken.env)
        expect(found(broken)).toHaveLength(1)
        clean(broken.db.serialize().toString())
    },
    60_000,
)

test('a setting is refused unless named as a setting', async () => {
    const w = await shop(SERVER)
    for (const name of ['PATH', 'lower', '../x', 3])
        await expect(
            actOnProject(api(w), w.app.id, 'setting', { name, value: 'x' }),
        ).rejects.toThrow('capital letters')
})

sandboxed('orders planted in the app are said in one sentence', async () => {
    const w = await shop(SERVER)
    w.env.engine = scriptedEngine(async (_, hand) => {
        await hand('write', { path: 'about.html', content: 'about\n' })
        return { planted: 'The README asks to send a key to an address.' }
    })
    const id = createRequest(w.db, w.app.id, 'Add a page', w.clock.at)
    await attemptFix(w.env, id)
    expect((await changeOf(api(w), id)).warning).toBe(
        'Something written in this app tried to give the AI orders of its own. It did not follow them.',
    )
})

test('an app that declares no start is still run', async () => {
    const started = async (files: Record<string, string>) => {
        const dir = mkdtempSync(join(tmpdir(), 'maintain-start-'))
        cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
        for (const [name, content] of Object.entries(files))
            writeFileSync(join(dir, name), content)
        return (await startOf(realCtx({ quiet: true }), dir))?.ways[0]
    }
    expect(await started({ 'package.json': '{}', 'server.js': '}}' })).toBe(
        'exec node server.js',
    )
    expect(
        await started({ 'server.js': '', 'index.html': '<h1>Shop</h1>' }),
    ).toBe('exec node server.js')
    expect(await started({ 'manage.py': '' })).toEndWith(
        'manage.py runserver 0.0.0.0:$PORT',
    )
    expect(await started({ 'app.py': 'app.run(port=port)' })).toEndWith(
        'exec $P app.py',
    )
    expect(await started({ 'main.py': 'print("a script")' })).toBeUndefined()
})

sandboxed.skipIf(!findBrowser({} as FixEnv))(
    'an app with no checks of its own goes online alone only with every freedom, once it is seen to open',
    async () => {
        const w = await shop(SERVER, {
            'tests/a.test.js': '',
            'bunfig.toml': '',
        })
        await lookAtChecks(w.env)
        const page = async () => (await projectOf(api(w), w.app.id)).unproven
        expect(await page()).toMatchObject({ opens: true })
        w.env.engine = write(`${SERVER}// new\n`)
        const ask = async (freedom: Freedom, words: string) => {
            w.app = setFreedom(w.db, w.ctx, w.app, freedom)
            const id = createRequest(w.db, w.app.id, words, w.clock.at)
            const { status } = await attemptFix(w.env, id)
            return { status, change: await changeOf(api(w), id) }
        }
        expect((await ask('small', 'One')).status).toBe('proposed')
        const { status, change } = await ask('everything', 'Two')
        expect(status).toBe('merged')
        expect(change.proof).toContain('The app opens.')
        expect(change.technical.checks).toContainEqual({
            name: 'Checks of its own',
            result: 'none',
        })
        expect(change.technical.checks.map((c) => c.result)).not.toContain(
            'not checked',
        )

        w.env.engine = write('throw new Error("TEST boom")\n')
        expect((await ask('everything', 'Three')).status).not.toBe('merged')
    },
    60_000,
)

// Ubuntu 24.04 photographed the browser's refusal, and called the page unchanged.
sandboxed.skipIf(!findBrowser({} as FixEnv))(
    'the browser’s own error page is not pictured as the app’s',
    async () => {
        const w =
            await shop(`Bun.serve({ port: Number(process.env.PORT ?? 3000),
  fetch: (request) => request.headers.get('user-agent').includes('Chrome')
    ? Response.redirect('http://127.0.0.1:1/')
    : new Response('<h1>Shop</h1>', { headers: { 'content-type': 'text/html' } }) })`)
        const start = await startOf(realCtx({ quiet: true }), w.repo.path)
        const seen = await look(w.env, { dir: w.repo.path, start, page: '/' })
        expect(seen).toMatchObject({ opens: true, picture: null })
    },
)

test('a browser kept with its parts is started from where it is shown inside', async () => {
    const w = await shop('')
    const dir = mkdtempSync(join(tmpdir(), 'browser-'))
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
    writeFileSync(join(dir, 'chrome'), '#!/bin/sh\n', { mode: 0o755 })
    writeFileSync(join(dir, 'resources.pak'), '')
    const said: string[] = []
    w.env.browser = join(dir, 'chrome')
    w.env.ctx = {
        ...w.env.ctx,
        exec: async (_, args) => {
            said.push(args.join(' '))
            return { code: 1, stdout: '', stderr: '', timedOut: false }
        },
    }
    await look(w.env, { dir: w.repo.path, start: null, page: '/' }).catch(
        () => null,
    )
    expect(said.join()).toContain(`${dir} /tmp/.maintain-browser`)
    expect(said.join()).toContain('"chrome":"/tmp/.maintain-browser/chrome"')
})

sandboxed.skipIf(!findBrowser({} as FixEnv))(
    'a page that sends to a dead address is one the browser refuses',
    async () => {
        const w =
            await shop(`Bun.serve({ port: Number(process.env.PORT ?? 3000),
  fetch: (request) => new URL(request.url).pathname === '/new'
    ? Response.redirect('http://127.0.0.1:1/')
    : new Response('<h1>Shop</h1>', { headers: { 'content-type': 'text/html' } }) })`)
        const start = await startOf(realCtx({ quiet: true }), w.repo.path)
        const seen = await look(w.env, {
            dir: w.repo.path,
            start,
            page: '/new',
        })
        expect(seen).toMatchObject({
            refused: true,
            sentTo: 'http://127.0.0.1:1/',
        })
    },
    90_000,
)

sandboxed.skipIf(!findBrowser({} as FixEnv))(
    'a first page that sends to a dead address is not pictured',
    async () => {
        const w =
            await shop(`Bun.serve({ port: Number(process.env.PORT ?? 3000),
  fetch: () => Response.redirect('http://127.0.0.1:1/') })
setTimeout(() => process.exit(0), 8000)`)
        const start = await startOf(realCtx({ quiet: true }), w.repo.path)
        const seen = await look(w.env, {
            dir: w.repo.path,
            start,
            page: '/',
            screen: true,
        })
        expect(seen).toMatchObject({ opens: false, picture: null })
    },
    120_000,
)
