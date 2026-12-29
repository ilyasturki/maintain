import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { type Page, expect, test } from '@playwright/test'

const root = resolve(import.meta.dirname, '..')
const HOSTED = 'https://app.test/add'
let folder: string

test.beforeAll(() => {
    folder = mkdtempSync(join(tmpdir(), 'maintain-site-'))
    for (const [name, hosted] of [
        ['offline', null],
        ['hosted', HOSTED],
    ] as const)
        execFileSync(
            'bun',
            [
                '-e',
                `import { buildSite } from './site/build.ts'; await buildSite(${JSON.stringify({ out: join(folder, name), hosted })})`,
            ],
            { cwd: root },
        )
})

test.afterAll(() => rmSync(folder, { recursive: true, force: true }))

async function open(page: Page, build = 'offline') {
    const elsewhere: string[] = []
    const missing: string[] = []
    await page.route('**/*', (route) => {
        const url = new URL(route.request().url())
        if (url.host !== 'site.test') {
            elsewhere.push(url.href)
            return route.fulfill({ body: 'the hosted app' })
        }
        const file = url.pathname === '/' ? '/index.html' : url.pathname
        const path = join(folder, build, file)
        if (existsSync(path)) return route.fulfill({ path })
        missing.push(file)
        return route.fulfill({ status: 404 })
    })
    await page.clock.install()
    await page.goto('http://site.test/')
    return { elsewhere, missing }
}

// Where the failed payment lies: in the app above the opening, or taken out below it.
async function failed(page: Page) {
    const error = page
        .locator('.hero')
        .getByText('Payment failed. Please try again.', { exact: true })
    const [line, mark] = await Promise.all([
        error.boundingBox(),
        page.locator('.hero .name').boundingBox(),
    ])
    return line!.y < mark!.y ? 'in the app' : 'taken out'
}

const settled = (page: Page) =>
    page.evaluate(() =>
        Promise.all(document.getAnimations().map((a) => a.finished)),
    )

// Lets the page see where it has been scrolled to.
const looked = (page: Page) =>
    page.evaluate(
        () =>
            new Promise<void>((done) => {
                new IntersectionObserver((_, eye) => {
                    eye.disconnect()
                    done()
                }).observe(document.body)
            }),
    )

test('a payment fails, is repaired once, and stays repaired', async ({
    page,
}) => {
    await open(page)
    expect(await failed(page)).toBe('in the app')
    await expect
        .poll(async () => {
            await page.clock.runFor(1000)
            return failed(page)
        })
        .toBe('taken out')
    await settled(page)
    await page.locator('footer').scrollIntoViewIfNeeded()
    await looked(page)
    await page.evaluate(() => scrollTo(0, 0))
    await looked(page)
    await page.clock.runFor(10_000)
    await settled(page)
    expect(await failed(page)).toBe('taken out')
})

test('with reduced motion the hero is still, already repaired', async ({
    page,
}) => {
    await page.emulateMedia({ reducedMotion: 'reduce' })
    await open(page)
    expect(await failed(page)).toBe('taken out')
    expect(await page.evaluate(() => document.getAnimations().length)).toBe(0)
})

test('by keyboard the address field leads to how to run it, and nowhere else', async ({
    page,
}) => {
    const { elsewhere, missing } = await open(page)
    await expect(page.getByRole('link', { name: /sign/i })).toHaveCount(0)
    const field = page.getByRole('textbox', { name: 'Your app’s address' })
    await page.keyboard.press('Tab')
    await expect(field.first()).toBeFocused()
    await page.keyboard.type('my-app.com')
    await page.keyboard.press('Tab')
    await expect(
        page.getByRole('button', { name: 'How to run it' }).first(),
    ).toBeFocused()
    await page.keyboard.press('Enter')
    await expect(
        page.getByRole('heading', { name: 'Run it on your own computer.' }),
    ).toBeVisible()
    await page.evaluate(() => document.fonts.ready)
    expect(elsewhere).toEqual([])
    expect(missing).toEqual([])
})

test('nothing overflows on a narrow screen', async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 640 })
    await open(page)
    for (const path of ['/', '/run.html']) {
        await page.goto(`http://site.test${path}`)
        await page.evaluate(() => document.fonts.ready)
        expect(
            await page.evaluate(() => document.documentElement.scrollWidth),
        ).toBe(320)
    }
})

test('once hosted, the field and « Sign in » lead to the app', async ({
    page,
}) => {
    await open(page, 'hosted')
    await expect(page.getByRole('link', { name: 'Sign in' })).toHaveAttribute(
        'href',
        HOSTED,
    )
    const field = page.getByRole('textbox', { name: 'Your app’s address' })
    await field.first().fill('my app')
    await field.first().press('Enter')
    await expect(
        page.getByText('An address looks like my-app.com'),
    ).toBeVisible()
    await field.first().fill('my-app.com')
    await field.first().press('Enter')
    await expect(page).toHaveURL(`${HOSTED}?app=my-app.com`)
})

test('the closing words keep their size on a phone', async ({ page }) => {
    await open(page)
    for (const width of [390, 320]) {
        await page.setViewportSize({ width, height: 800 })
        await expect(
            page.getByText('It works on the account you already pay for.'),
        ).toHaveCSS('font-size', '20px')
    }
})
