import { readdirSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import type { BrowserContext, Page } from '@playwright/test'
import {
    E2E_TOKEN,
    type Served,
    type Tried,
    type World,
    button,
    expect,
    test,
    title,
    triedApp,
} from './support.ts'

// The browser signs in as a person does, so that no header reaches the app.
test.use({ extraHTTPHeaders: {} })
test.slow()

const html = (body: string) =>
    `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Bakery</title><body>${body}</body></html>`

const SITE = {
    before: { 'index.html': html('<h1>Bakery</h1>') },
    after: {
        'index.html': html('<h1>Bakery</h1><a href="/hours.html">Hours</a>'),
        'hours.html': html('<h1>Open from 7</h1>'),
    },
    page: '/',
}

const BUILT = {
    before: {
        'package.json': JSON.stringify({
            name: 'bakery',
            scripts: { build: 'sh build.sh', start: 'bun serve.js' },
        }),
        'build.sh': 'mkdir -p dist && cp page.html dist/index.html\n',
        'serve.js': `const kept = []
Bun.serve({
  port: process.env.PORT,
  async fetch(request) {
    const { pathname } = new URL(request.url)
    if (pathname === '/order') {
      const form = await request.formData()
      const file = form.get('photo')
      kept.push(form.get('bread') + ' ' + file.name + ' ' + file.size)
      return Response.redirect('http://localhost:' + process.env.PORT + '/orders', 303)
    }
    if (pathname === '/orders') return new Response('<h1>Orders</h1><p>' + kept.join() + '</p>', { headers: { 'content-type': 'text/html' } })
    return new Response(Bun.file('dist/index.html'))
  },
})
`,
        'page.html': html('<h1>Bakery</h1>'),
    },
    after: {
        'page.html': html(
            '<h1>Order bread</h1><form method="post" action="/order" enctype="multipart/form-data"><label>Bread <input name="bread"></label><label>Photo <input type="file" name="photo"></label><button>Order</button></form>',
        ),
    },
    page: '/order-page',
}

// Bun's own dev server: its page learns of a change to a file through a socket.
const DEV = {
    before: {
        'package.json': JSON.stringify({
            name: 'bakery',
            scripts: { dev: 'bun dev.js' },
        }),
        'dev.js': `import page from './index.html'
Bun.serve({
  port: process.env.PORT,
  development: { hmr: true },
  routes: {
    '/': page,
    '/bake': async () => {
      await Bun.write('bread.js', "export const bread = 'Rye, just baked'\\n")
      return new Response('baked')
    },
  },
})
`,
        'index.html': html(
            '<h1></h1><button>Bake</button><script type="module" src="./main.js"></script>',
        ),
        'main.js': `import { bread } from './bread.js'
document.querySelector('h1').textContent = bread
document.querySelector('button').onclick = () => fetch('/bake')
import.meta.hot.accept()
`,
        'bread.js': "export const bread = 'Bread'\n",
    },
    after: { 'bread.js': "export const bread = 'Sourdough'\n" },
    page: '/',
}

const BROKEN = {
    before: {
        'package.json': JSON.stringify({
            name: 'bakery',
            scripts: { start: 'bun serve.js' },
        }),
        'serve.js': 'process.exit(0)\n',
    },
    after: { 'serve.js': "throw new Error('nope')\n" },
    page: '/',
}

const ready = (
    start: (world: World) => Promise<Served>,
    made: Tried,
    more: World = {},
): Promise<Served> => start({ ...triedApp(made), ...more })

async function open(page: Page, served: Served): Promise<void> {
    await page.goto(`${served.url}/login`)
    await page.getByLabel('Password').fill(E2E_TOKEN)
    await button(page, 'Open').click()
    await page.goto(`${served.url}/#/changes/${served.ids.bread}`)
    await expect(title(page)).toBeVisible()
}

async function tryIt(page: Page, context: BrowserContext): Promise<Page> {
    const [tab] = await Promise.all([
        context.waitForEvent('page'),
        button(page, 'Try it').click(),
    ])
    await expect(tab.getByRole('heading', { level: 1 })).toHaveText(
        'Starting Bakery…',
    )
    await expect(tab.getByText('it is connected to the internet')).toBeVisible()
    await tab.waitForURL(/^http:\/\/[\da-f]{32}\.localhost:\d+\//, {
        timeout: 90_000,
    })
    return tab
}

const left = (served: Served): string[] => {
    const desks = join(served.state, 'desks')
    return existsSync(desks) ?
            readdirSync(desks).filter((name) => name.startsWith('trial'))
        :   []
}

test('a site is clicked through before the yes, and the yes ends it', async ({
    page,
    context,
    start,
}, info) => {
    const served = await ready(start, SITE)
    await open(page, served)
    await page.screenshot({ path: info.outputPath('can.png') })
    const tab = await tryIt(page, context)
    await tab.getByRole('link', { name: 'Hours' }).click()
    await expect(tab.getByRole('heading')).toHaveText('Open from 7')
    await expect(page.getByText('It is open to be tried.')).toBeVisible()
    await page.screenshot({ path: info.outputPath('open.png') })
    await button(page, 'Add it').click()
    await expect.poll(() => left(served)).toEqual([])
    const again = await tab.reload()
    expect(again?.status()).toBe(404)
    await expect(tab.getByRole('heading')).toHaveText('This trial has ended.')
    await tab.screenshot({ path: info.outputPath('ended.png') })
    await tab.getByRole('link', { name: 'Back to maintain' }).click()
    await expect(
        tab.getByLabel('Password').or(title(tab)).first(),
    ).toBeVisible()
})

test('an app that is built takes a form and a file', async ({
    page,
    context,
    start,
}) => {
    const served = await ready(start, BUILT)
    await open(page, served)
    const tab = await tryIt(page, context)
    expect(new URL(tab.url()).pathname).toBe('/order-page')
    await tab.getByLabel('Bread').fill('Rye')
    await tab.getByLabel('Photo').setInputFiles({
        name: 'rye.png',
        mimeType: 'image/png',
        buffer: Buffer.alloc(2_000_000),
    })
    await tab.getByRole('button', { name: 'Order' }).click()
    await expect(tab.getByText('Rye rye.png 2000000')).toBeVisible()

    await button(page, 'Stop trying').click()
    await expect(button(page, 'Try it')).toBeVisible()
    await expect.poll(() => left(served)).toEqual([])
    await expect(button(page, 'Add it')).toBeEnabled()
})

test('the page of a dev server hears of what changes', async ({
    page,
    context,
    start,
}) => {
    const served = await ready(start, DEV)
    await open(page, served)
    const tab = await tryIt(page, context)
    await expect(tab.getByRole('heading')).toHaveText('Sourdough')
    await tab.evaluate(() => {
        document.title = 'never loaded again'
    })
    await tab.getByRole('button', { name: 'Bake' }).click()
    await expect(tab.getByRole('heading')).toHaveText('Rye, just baked')
    await expect(tab).toHaveTitle('never loaded again')
})

test('an app that does not start says so in both pages', async ({
    page,
    context,
    start,
}, info) => {
    const served = await ready(start, BROKEN)
    await open(page, served)
    const [tab] = await Promise.all([
        context.waitForEvent('page'),
        button(page, 'Try it').click(),
    ])
    await expect(tab.getByText('It does not start.')).toBeVisible()
    await tab.screenshot({ path: info.outputPath('cannot-tab.png') })
    await expect(page.getByText('It does not start.')).toBeVisible()
    await page.screenshot({ path: info.outputPath('cannot.png') })
    await expect(button(page, 'Try it again')).toBeEnabled()
    await expect(button(page, 'Add it')).toBeEnabled()
    await expect(button(page, 'No thanks')).toBeEnabled()
})

test('the app cannot reach the page it was opened from', async ({
    page,
    context,
    start,
}) => {
    const served = await ready(start, SITE)
    await open(page, served)
    const tab = await tryIt(page, context)
    const tool = served.url
    const got = await tab.evaluate(async (at) => {
        const ask = (path: string, init: RequestInit = {}) =>
            fetch(at + path, { credentials: 'include', ...init }).then(
                async (answer) => answer.text(),
                () => 'refused',
            )
        document.cookie = 'maintain_session=x; path=/; domain=localhost'
        document.cookie = 'maintain_session=y; path=/'
        const frame = document.createElement('iframe')
        frame.src = at
        document.body.append(frame)
        await new Promise((done) => {
            frame.addEventListener('load', done)
        })
        let inside = 'closed'
        try {
            inside = frame.contentDocument?.body.innerText ?? 'closed'
        } catch {}
        return {
            opener: window.opener === null,
            cookie: document.cookie,
            inside,
            home: await ask('/api/home'),
            pressed: await ask('/api/home/pause', {
                method: 'POST',
                headers: { 'x-maintain': '1' },
            }),
        }
    }, tool)
    expect(got).toEqual({
        opener: true,
        cookie: 'maintain_session=y',
        inside: 'closed',
        home: 'refused',
        pressed: 'refused',
    })
    const kept = await context.cookies(tool)
    expect(kept.map(({ name }) => name)).toEqual(['maintain_session'])
    await page.reload()
    await expect(title(page)).toHaveText(/bread of the day/)
    await expect(page.getByText('It is open to be tried.')).toBeVisible()

    // Sent there by the app, a tab shows the page signed out.
    await tab.evaluate((at) => {
        location.href = at
    }, tool)
    await expect(tab.getByLabel('Password')).toBeVisible()
})

test('a dry run starts nothing, and says so', async ({ page, start }) => {
    const served = await ready(start, SITE, { dry: true })
    await open(page, served)
    await button(page, 'Try it').click()
    await expect(
        page.getByText('This is a dry run, so nothing was changed'),
    ).toBeVisible()
    expect(left(served)).toEqual([])
})
