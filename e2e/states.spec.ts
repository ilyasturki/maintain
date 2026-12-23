import { renameSync } from 'node:fs'
import type { Page } from '@playwright/test'
import { makeRepo } from '../tests/kit.ts'
import {
    APPS,
    E2E_TOKEN,
    type World,
    addFolder,
    ago,
    allowance,
    command,
    expect,
    house,
    noSideways,
    test,
} from './support.ts'

const head = (page: Page) => page.getByRole('heading', { level: 1 })
const app = (page: Page, id: string) => page.locator(`[data-app="${id}"]`)

test('a window says bright, resting, paused and waiting, together when true', async ({
    page,
    start,
}) => {
    const served = await start(house())
    await page.goto(served.url)
    for (const [id, look, calls] of [
        ['lunchbox', 'bright', 'true'],
        ['clubcalendar', 'dimmed', 'true'],
        ['tidyinvoice', 'dimmed', 'true'],
        ['fern', 'closed', 'false'],
    ] as const) {
        await expect(app(page, id)).toHaveAttribute('data-look', look)
        await expect(app(page, id)).toHaveAttribute('data-calls', calls)
    }
})

const WHOLE: [string, World, RegExp, RegExp][] = [
    [
        'stopped at the allowance',
        { allowance: allowance(64), working: [] },
        /Claude is stopped until \w+day/,
        /60% of your plan’s week is used, the most you allow\. Your apps stay online\./,
    ],
    [
        'paused by the user',
        { paused: true, working: [] },
        /Paused by you\./,
        /Your apps stay online\./,
    ],
    [
        'AI signed out',
        { ai: 'out', working: [] },
        /Claude is not connected\./,
        /claude auth login/,
    ],
    [
        'the service stopped',
        { running: false },
        /Stopped\./,
        /Nothing is being done\./,
    ],
]
for (const [name, world, said, detail] of WHOLE)
    test(`the whole says: ${name}`, async ({ page, start }) => {
        const served = await start(house(world))
        await page.goto(served.url)
        await expect(head(page)).toContainText(said)
        await expect(page.getByRole('main')).toContainText(detail)
        await expect(page.locator('[data-look=bright]')).toHaveCount(0)
        await noSideways(page)
    })

test('a service that stops answering is said at once, the last content kept', async ({
    page,
    start,
}) => {
    const served = await start(house())
    await page.goto(served.url)
    await expect(page.locator('[data-look=bright]')).toHaveCount(1)
    await served.stopServer()
    await expect(head(page)).toContainText('no longer answers.')
    await expect(page.locator('[data-app]')).toHaveCount(4)
    await expect(page.locator('[data-look=bright]')).toHaveCount(0)
    await expect(page.getByRole('region', { name: 'Needs you' })).toHaveCount(0)
    await served.startServer()
    await expect(head(page)).toContainText('Running.')
    await expect(page.locator('[data-look=bright]')).toHaveCount(1)
})

test('no network is told apart from a stopped service', async ({
    page,
    context,
    start,
}) => {
    const served = await start(house())
    await page.goto(served.url)
    await expect(head(page)).toContainText('Running.')
    await context.setOffline(true)
    await expect(head(page)).toContainText('No connection.')
    await expect(page.locator('[data-app]')).toHaveCount(4)
    await context.setOffline(false)
    await expect(head(page)).toContainText('Running.')
})

test('the page follows the work by itself, without a reload or a jump', async ({
    page,
    start,
}) => {
    const served = await start(house({ findings: {}, working: [] }))
    await page.goto(served.url)
    await expect(head(page)).toContainText('Nothing needs you.')
    await expect(page).toHaveTitle(/^(?!\()/)
    const icon = page.locator('link[rel=icon]')
    const calm = await icon.getAttribute('href')
    await page.evaluate(() => Object.assign(window, { same: true }))
    const place = () => app(page, 'tidyinvoice').boundingBox()
    const before = await place()
    const response = await page.request.post(
        `${served.url}/api/projects/tidyinvoice/ask`,
        {
            headers: { 'x-maintain': '1', origin: served.url },
            data: { text: 'Late fees' },
        },
    )
    const { id } = (await response.json()) as { id: string }
    served.move(id, {
        state: 'needs_you',
        question: { text: 'After how many days?', options: ['14', '30'] },
    })
    await expect(head(page)).toContainText('One thing needs you.')
    await expect(app(page, 'tidyinvoice')).toHaveAttribute('data-calls', 'true')
    await expect(page).toHaveTitle(/^\(1\)/)
    expect(await icon.getAttribute('href')).not.toBe(calm)
    expect(await place()).toEqual(before)
    expect(await page.evaluate(() => 'same' in window)).toBe(true)
})

test('a change says where it was sent, and what the site answers', async ({
    page,
    start,
}) => {
    const served = await start(house())
    const id = served.ids.online as string
    const sent = (change: object) =>
        served.move(id, { change: { deliveryAt: ago(4), ...change } })
    sent({
        delivery: 'saved',
        deliveryNote:
            "It is kept beside the folder on this computer: bring it there from the app's page.",
    })
    await page.goto(`${served.url}/#/changes/${id}`)
    await expect(page.getByText('Saved on this computer.')).toBeVisible()
    await expect(
        page.getByText('It is kept beside the folder on this computer'),
    ).toBeVisible()
    await expect(page.getByText(/^Online since/)).toHaveCount(0)
    sent({ delivery: 'live', deliveryNote: null })
    await expect(
        page.getByText('It is online, and your site answers.'),
    ).toBeVisible()
    sent({
        delivery: 'failed',
        failure: 'It was sent, but your site does not answer.',
        failureNext: 'Undo it to go back to how it was before.',
    })
    await expect(
        page.getByText('It was sent, but your site does not answer.'),
    ).toBeVisible()
    await expect(
        page.getByText('Undo it to go back to how it was before.'),
    ).toBeVisible()
    await expect(page.getByRole('button', { name: 'Undo' })).toBeVisible()
})

test('a visitor without the key gets one door, and it opens', async ({
    browser,
    start,
}) => {
    const served = await start(house())
    const context = await browser.newContext({ extraHTTPHeaders: {} })
    const page = await context.newPage()
    await page.goto(served.url)
    await expect(page.locator('[data-app]')).toHaveCount(0)
    await page.locator('input').fill(E2E_TOKEN)
    await page.getByRole('button').click()
    await expect(page.locator('[data-app]')).toHaveCount(4)
    await context.close()
})

test('every page holds at 320 pixels with long names and forty apps', async ({
    page,
    start,
}) => {
    const long =
        'The Extraordinarily Long Named Neighbourhood Library Reservations Desk'
    const word = 'Donaudampfschifffahrtsgesellschaftskapitänsmützenabzeichen'
    const world = house()
    const apps = [
        ...(world.apps ?? []).map((one, i) =>
            i === 0 ? { ...one, name: word } : one,
        ),
        ...Array.from({ length: 36 }, (_unused, i) => ({
            id: `more${i}`,
            name: i % 2 ? `${long} ${i}` : `Shop ${i}`,
            focus: 'maintain' as const,
        })),
    ]
    const served = await start({ ...world, apps })
    await page.setViewportSize({ width: 320, height: 640 })
    for (const path of [
        '#/',
        '#/?open=ai',
        '#/?open=since',
        '#/apps/lunchbox',
        '#/apps/lunchbox?open=rules',
        '#/apps/lunchbox?open=free',
        '#/start/ai',
        '#/start/app',
        ...Object.values(served.ids).map((id) => `#/changes/${id}`),
    ]) {
        await page.goto('about:blank')
        await page.goto(`${served.url}/${path}`)
        await expect(head(page)).toBeVisible()
        await noSideways(page)
    }
    await page.goto(served.url)
    await expect(page.locator('[data-app]')).toHaveCount(40)
})

test('no page speaks of the inside', async ({ page, start }) => {
    const served = await start(house())
    const words =
        /\b(finding|watcher|detector|tier|policy|branch|pull request|merge|commit|lockfile|sandbox|test suite|CI)s?\b/i
    for (const path of [
        '#/',
        '#/?open=ai',
        '#/?open=since',
        '#/apps/lunchbox',
        '#/apps/lunchbox?open=next',
        '#/apps/tidyinvoice?open=done',
        '#/apps/lunchbox?open=free',
        '#/start/ai',
        '#/start/app',
        ...Object.values(served.ids).map((id) => `#/changes/${id}`),
    ]) {
        await page.goto('about:blank')
        await page.goto(`${served.url}/${path}`)
        await expect(head(page)).toBeVisible()
        expect(await page.locator('body').innerText()).not.toMatch(words)
    }
})

const LIMIT = /Claude reached the 60% you allow, goes on \w+day at \d+:\d+/
const TRUE_EVERYWHERE: [string, World, RegExp | null, RegExp, RegExp][] = [
    [
        'stopped at the allowance',
        { allowance: allowance(64), working: [] },
        null,
        LIMIT,
        LIMIT,
    ],
    [
        'signed out',
        { ai: 'out', working: [] },
        /Claude is not connected\..*claude auth login/s,
        /Waits until you sign in to Claude\./,
        /It starts once you sign in to Claude\./,
    ],
    [
        'paused',
        { paused: true, working: [] },
        /Paused by you\..*Resume/s,
        /It goes on once you resume\./,
        /It starts once you resume\./,
    ],
    [
        'the service stopped',
        { running: false, working: [] },
        /Stopped\..*cli\.ts start/s,
        /It goes on once maintain is started\./,
        /It starts once maintain is started\./,
    ],
]
for (const [name, world, notice, onApp, onChange] of TRUE_EVERYWHERE)
    test(`an app and a change tell the same truth as home: ${name}`, async ({
        page,
        start,
    }) => {
        const served = await start(house(world))
        const response = await page.request.post(
            `${served.url}/api/projects/lunchbox/ask`,
            {
                headers: { 'x-maintain': '1', origin: served.url },
                data: { text: 'Print the week' },
            },
        )
        const { id } = (await response.json()) as { id: string }
        for (const [path, says] of [
            ['apps/lunchbox', onApp],
            [`changes/${id}`, onChange],
        ] as const) {
            await page.goto('about:blank')
            await page.goto(`${served.url}/#/${path}`)
            await expect(page.getByRole('main')).toContainText(says)
            const told = page.locator('.notice')
            if (notice) await expect(told).toContainText(notice)
            else await expect(told).toHaveCount(0)
            await noSideways(page)
        }
    })

test('clocks stop when nobody answers any more', async ({ page, start }) => {
    const served = await start(house())
    await page.goto(`${served.url}/#/changes/${served.ids.working}`)
    const current = page.locator('[aria-current=step]')
    await expect(current).toContainText('min')
    await served.stopServer()
    await expect(page.locator('.notice')).toContainText('no longer answers')
    await expect(current).not.toContainText('min')
    await page.goto('about:blank')
})

test('on the smallest phone a question is on screen with its answers', async ({
    page,
    start,
}) => {
    const served = await start(house())
    await page.setViewportSize({ width: 320, height: 640 })
    await page.goto(`${served.url}/#/changes/${served.ids.question}`)
    await expect(page.locator('.ask')).toBeInViewport({ ratio: 1 })
    await expect(
        page.getByRole('button', { name: 'Refuse it' }),
    ).toBeInViewport({ ratio: 1 })
})

test('resuming from another window opens the shutter of an app page', async ({
    page,
    start,
}) => {
    const served = await start(house({ paused: true, working: [] }))
    await page.goto(`${served.url}/#/apps/lunchbox`)
    await expect(page.locator('.window')).toHaveAttribute('data-look', 'closed')
    await page.request.post(`${served.url}/api/home/resume`, {
        headers: { 'x-maintain': '1', origin: served.url },
    })
    await expect(page.locator('.window')).toHaveAttribute(
        'data-look',
        'clear',
        { timeout: 5000 },
    )
    await expect(page.locator('.notice')).toHaveCount(0)
})

test('the keyboard reaches the decision before the windows', async ({
    page,
    start,
}) => {
    const served = await start(house())
    await page.goto(served.url)
    const need = page.getByRole('region', { name: 'Needs you' })
    await expect(need).toBeVisible()
    await page.getByRole('heading', { level: 1 }).focus()
    for (;;) {
        await page.keyboard.press('Tab')
        const at = await page.evaluate(() => {
            const on = document.activeElement
            return (
                on?.closest('[data-app]') ? 'window'
                : on?.closest('[aria-label="Needs you"]') ? 'decision'
                : on === document.body ? 'nowhere'
                : 'before'
            )
        })
        if (at === 'before') continue
        expect(at).toBe('decision')
        break
    }
})

const crowd = Array.from({ length: 14 }, (_, i) => ({
    id: `more-${i}`,
    name: `More ${i}`,
}))

test('the bar of a phone never hides the end of a page', async ({
    page,
    start,
}, info) => {
    test.skip(
        !info.project.name.startsWith('phone'),
        'only phones have the bar',
    )
    const served = await start(house({ apps: [...APPS, ...crowd] }))
    for (const [path, bar] of [
        ['#/', '.dock'],
        [`#/changes/${served.ids.ready}`, '.decide'],
        [`#/changes/${served.ids.question}`, '.decide'],
    ] as const) {
        await page.goto('about:blank')
        await page.goto(`${served.url}/${path}`)
        await expect(page.locator(bar)).toBeVisible()
        const hidden = () =>
            page.evaluate((selector) => {
                const shelf = document.querySelector(selector) as Element
                const { top, bottom } = shelf.getBoundingClientRect()
                return [
                    ...document.querySelectorAll('main a, main button, main p'),
                ]
                    .filter((node) => !shelf.contains(node))
                    .filter((node) => {
                        const box = node.getBoundingClientRect()
                        return (
                            box.height > 0
                            && box.bottom > top + 1
                            && box.top < bottom
                        )
                    })
                    .map((node) => node.textContent?.trim())
            }, bar)
        await page.evaluate(() => scrollTo(0, document.body.scrollHeight))
        await expect.poll(hidden).toEqual([])
    }
})

test('coming back to the tab refreshes the page and keeps its place', async ({
    page,
    start,
}) => {
    const served = await start(
        house({
            apps: [
                ...APPS,
                ...crowd,
                ...crowd.map((a) => ({ ...a, id: `${a.id}b` })),
            ],
        }),
    )
    await page.goto(served.url)
    await expect(app(page, 'more-13b')).toBeAttached()
    await page.evaluate(() => scrollTo(0, 400))
    const place = () => page.evaluate(() => scrollY)
    await expect.poll(place).toBe(400)
    const refreshed = page.waitForResponse(/\/api\/home$/)
    await page.evaluate(() =>
        document.dispatchEvent(new Event('visibilitychange')),
    )
    await refreshed
    await page.waitForTimeout(300)
    expect(await place()).toBe(400)
})

test('an app kept in a folder says what is not online, then that it is out of reach', async ({
    page,
    start,
}) => {
    const served = await start()
    const repo = makeRepo({
        parent: served.home.env.HOME,
        name: 'TEST-notes',
        remote: true,
    })
    await addFolder(served, repo.path)
    command(served, 'scan')
    repo.commit('docs: not sent', { 'ideas.md': 'later\n' })
    const note = page.getByText(
        'Your own copy has work that is not online yet; the agent works on what is online.',
    )
    await page.goto(`${served.url}/#/apps/test-notes`)
    await expect(note).toBeVisible()
    await noSideways(page)

    renameSync(repo.remotePath as string, `${repo.remotePath}.away`)
    command(served, 'scan')
    await page.reload()
    await expect(page.getByRole('main')).toContainText(
        /could not be reached\. Nothing is sent; it tries again /,
    )
    await expect(note).toHaveCount(0)
})
