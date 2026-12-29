import type { Locator, Page, Route } from '@playwright/test'
import type { Home, Project, Telling } from '../src/api/product.ts'
import { browser } from '../tests/tell-kit.ts'
import {
    E2E_TOKEN,
    type Served,
    api,
    button,
    expect,
    house,
    sheet,
    test,
    visit,
} from './support.ts'

const radio = (page: Page, name: RegExp) => page.getByRole('radio', { name })
const alert = (page: Page) => sheet(page).getByRole('alert')
const project = (served: Served) =>
    api<Project>(served, '/api/projects/lunchbox')
const freedom = async (served: Served) => (await project(served)).freedom

type Answer = (route: Route) => Promise<void>
const refuse: Answer = (route) =>
    route.fulfill({ status: 400, json: { error: 'The disk is full' } })

// Each save of `path`, the first one saved but answered only on release.
async function holdFirst(
    page: Page,
    path: string,
    answer?: Answer,
): Promise<{ sent: unknown[]; release: () => void }> {
    let release = (): void => {}
    const released = new Promise<void>((resolve) => (release = resolve))
    const sent: unknown[] = []
    await page.route(`**${path}`, async (route) => {
        sent.push(route.request().postDataJSON())
        if (sent.length > 1) return route.continue()
        const response = answer ? null : await route.fetch()
        await released
        await (response ? route.fulfill({ response }) : answer!(route))
    })
    return { sent, release: () => release() }
}

// What the page showed at every frame since, without its repeats.
async function watched(control: Locator): Promise<() => Promise<string[]>> {
    const seen = await control.evaluateHandle((node) => {
        const states: string[] = []
        const look = (): void => {
            const { type, checked, value } = node as HTMLInputElement
            const state = String(type === 'radio' ? checked : value)
            if (states.at(-1) !== state) states.push(state)
            requestAnimationFrame(look)
        }
        look()
        return states
    })
    return () => seen.evaluate((states) => states)
}

type Choosing = {
    what: string
    open: string
    path: string
    first: (page: Page) => Promise<unknown>
    last: (page: Page) => Promise<unknown>
    control: (page: Page) => Locator
    shown: string
    saved: (served: Served) => Promise<unknown>
    is: unknown
}
const slider = (page: Page) => page.getByRole('slider')
const hour = (page: Page) => page.getByLabel('Hour of the summary')
const CHOICES: Choosing[] = [
    {
        what: 'what it may change alone',
        open: 'settings',
        path: '/api/projects/lunchbox/freedom',
        first: (page) => radio(page, /^Everything/).check(),
        last: (page) => radio(page, /^Nothing/).check(),
        control: (page) => radio(page, /^Nothing/),
        shown: 'true',
        saved: freedom,
        is: 'ask',
    },
    {
        what: 'its job',
        open: 'job',
        path: '/api/projects/lunchbox/start',
        first: (page) => radio(page, /^Fix/).check(),
        last: (page) => radio(page, /^Build/).check(),
        control: (page) => radio(page, /^Build/),
        shown: 'true',
        saved: async (served) => (await project(served)).focus,
        is: 'build',
    },
    {
        what: 'the hour of the summary',
        open: 'tell',
        path: '/api/summary',
        first: (page) => hour(page).selectOption('7'),
        last: (page) => hour(page).selectOption('9'),
        control: hour,
        shown: '9',
        saved: async (served) =>
            (await api<Telling>(served, '/api/push')).summary.hour,
        is: 9,
    },
    {
        what: 'the share of the week',
        open: 'ai',
        path: '/api/ai/stop',
        first: (page) => slider(page).press('ArrowRight'),
        last: (page) => slider(page).press('Home'),
        control: slider,
        shown: '5',
        saved: async (served) =>
            (await api<Home>(served, '/api/home')).ai.stopAtPercent,
        is: 5,
    },
]

async function open(page: Page, served: Served, which: string): Promise<void> {
    if (which === 'tell')
        await page.request.post(`${served.url}/api/push`, {
            headers: { authorization: `Bearer ${E2E_TOKEN}` },
            data: {
                subscription: browser('https://push.example.net/e2e')
                    .subscription,
            },
        })
    await visit(page, served, `apps/lunchbox?open=${which}`)
}

for (const { what, first, last, control, ...choice } of CHOICES) {
    test(`${what}: the last choice stays, whenever the first is answered`, async ({
        page,
        start,
    }) => {
        const served = await start(house())
        const { sent, release } = await holdFirst(page, choice.path)
        await open(page, served, choice.open)
        await first(page)
        await expect.poll(() => sent.length).toBe(1)
        await last(page)
        const states = await watched(control(page))
        release()
        await expect.poll(() => sent.length).toBe(2)
        await expect.poll(() => choice.saved(served)).toBe(choice.is)
        await page.waitForLoadState('networkidle')
        expect(await states()).toEqual([choice.shown])
        await expect(alert(page)).toHaveCount(0)
        await page.reload()
        await expect
            .poll(async () => (await watched(control(page)))())
            .toEqual([choice.shown])
    })

    test(`${what}: the first choice failing leaves the last one`, async ({
        page,
        start,
    }) => {
        const served = await start(house())
        const { sent, release } = await holdFirst(page, choice.path, refuse)
        await open(page, served, choice.open)
        await first(page)
        await expect.poll(() => sent.length).toBe(1)
        await last(page)
        const states = await watched(control(page))
        release()
        await expect.poll(() => sent.length).toBe(2)
        await expect.poll(() => choice.saved(served)).toBe(choice.is)
        await page.waitForLoadState('networkidle')
        expect(await states()).toEqual([choice.shown])
        await expect(alert(page)).toHaveCount(0)
    })
}

test('of three choices in a row, the third is kept', async ({
    page,
    start,
}) => {
    const served = await start(house())
    const path = '/api/projects/lunchbox/freedom'
    const { sent, release } = await holdFirst(page, path)
    await open(page, served, 'settings')
    await radio(page, /^Everything/).check()
    await expect.poll(() => sent.length).toBe(1)
    await radio(page, /^Nothing/).check()
    await radio(page, /^Repairs/).check()
    const states = await watched(radio(page, /^Repairs/))
    release()
    await expect.poll(() => freedom(served)).toBe('small')
    expect(sent.at(-1)).toEqual({ freedom: 'small' })
    await page.waitForLoadState('networkidle')
    expect(await states()).toEqual(['true'])
})

test('a choice made in a sheet opened again wins over the one still being saved', async ({
    page,
    start,
}) => {
    const served = await start(house())
    const path = '/api/projects/lunchbox/freedom'
    const { sent, release } = await holdFirst(page, path)
    await open(page, served, 'settings')
    await radio(page, /^Everything/).check()
    await expect.poll(() => sent.length).toBe(1)
    await button(page, /^Its job/).click()
    await expect(radio(page, /^Build/)).toBeVisible()
    await page.evaluate(() => {
        location.hash = '#/apps/lunchbox?open=settings'
    })
    await expect(radio(page, /^Everything/)).toBeChecked()
    await radio(page, /^Nothing/).check()
    release()
    await expect.poll(() => sent.length).toBe(2)
    await expect.poll(() => freedom(served)).toBe('ask')
    await expect(radio(page, /^Nothing/)).toBeChecked()
})

test('a job chosen while paused is the one Start goes on with', async ({
    page,
    start,
}) => {
    const served = await start(house())
    await open(page, served, 'settings')
    await button(page, 'Pause Lunchbox').click()
    await expect(sheet(page)).toHaveCount(0)
    const { sent, release } = await holdFirst(
        page,
        '/api/projects/lunchbox/start',
        (route) => route.continue(),
    )
    await open(page, served, 'job')
    await radio(page, /^Fix/).check()
    await expect.poll(() => sent.length).toBe(1)
    await page.evaluate(() => {
        location.hash = '#/apps/lunchbox?open=settings'
    })
    await expect(button(page, /^Its job/)).toContainText('Fix')
    await button(page, 'Back to the app').click()
    await button(page, 'Start').click()
    await expect.poll(() => sent.length).toBe(2)
    release()
    expect(sent.at(-1)).toEqual({ focus: 'fix' })
    await expect.poll(async () => (await project(served)).focus).toBe('fix')
})

test('a refused choice shows what is in force, and why', async ({
    page,
    start,
}) => {
    const served = await start(house())
    const path = '/api/projects/lunchbox/freedom'
    const { release } = await holdFirst(page, path, refuse)
    release()
    await open(page, served, 'settings')
    await expect(radio(page, /^Nothing/)).toBeChecked()
    await radio(page, /^Everything/).click()
    await expect(alert(page)).toHaveText('The disk is full.')
    await expect(radio(page, /^Nothing/)).toBeChecked()
    expect(await freedom(served)).toBe('ask')

    await radio(page, /^Everything/).check()
    await expect.poll(() => freedom(served)).toBe('everything')
    await expect(alert(page)).toHaveCount(0)
})

test('a choice saved without an answer is shown as it was saved', async ({
    page,
    start,
}) => {
    const served = await start(house())
    const path = '/api/projects/lunchbox/freedom'
    const { sent, release } = await holdFirst(page, path, async (route) => {
        await route.fetch()
        await route.abort()
    })
    await open(page, served, 'settings')
    await radio(page, /^Everything/).check()
    await expect.poll(() => sent.length).toBe(1)
    release()
    await expect.poll(() => freedom(served)).toBe('everything')
    await expect(button(page, /^Pause/)).toBeEnabled()
    await expect(radio(page, /^Everything/)).toBeChecked()
    await expect(alert(page)).toHaveCount(0)
})
