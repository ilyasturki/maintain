import { renameSync } from 'node:fs'
import { makeRepo } from '../tests/kit.ts'
import {
    APPS,
    E2E_TOKEN,
    FINDINGS,
    type World,
    addFolder,
    ago,
    allowance,
    answering,
    button,
    command,
    expect,
    house,
    noSideways,
    sheet,
    strip,
    test,
    title,
    visit,
} from './support.ts'

const quiet = (more: World = {}): World =>
    house({ findings: {}, working: [], ...more })
const LONG = '/api/pictures/long-after-whole.png'
const SHEETS = [
    'done',
    'away',
    'waiting',
    'apps',
    'ask',
    'settings',
    'job',
    'rules',
    'address',
    'secrets',
    'folder',
    'ai',
    'how',
    'remove',
]

const WHOLE: [string, World, RegExp, RegExp][] = [
    [
        'stopped at the allowance',
        { allowance: allowance(64) },
        /Claude is stopped until \w+day/,
        /60% of your plan’s week is used, the most you allow\. Your apps stay online\./,
    ],
    [
        'AI signed out',
        { ai: 'out' },
        /Claude is not connected\./,
        /What needs an AI waits\./,
    ],
    [
        'the service stopped',
        { running: false },
        /Stopped\./,
        /Nothing is being done\..*cli\.ts start/s,
    ],
]
for (const [name, world, said, detail] of WHOLE)
    test(`the strip says what stops everything: ${name}`, async ({
        page,
        start,
    }) => {
        const served = await start(
            house({ working: [], findings: {}, ...world }),
        )
        await visit(page, served, 'apps/lunchbox')
        await expect(strip(page)).toHaveText(said)
        await expect(title(page)).toHaveText('Lunchbox')
        await noSideways(page)
        await button(page, 'See').click()
        await expect(sheet(page)).toContainText(said)
        await expect(sheet(page)).toContainText(detail)
        await noSideways(page)
    })

test('a question is still asked once the week’s allowance is used', async ({
    page,
    start,
}) => {
    const served = await start(house({ working: [], allowance: allowance(75) }))
    await visit(page, served, 'apps/lunchbox')
    await expect(title(page)).toHaveText('Sign in with Google.')
    await button(page, 'No thanks').click()
    await button(page, 'Close').click()
    await expect(strip(page)).toHaveText(/^Claude is stopped until/)
})

test('paused is said, and one press starts it all again', async ({
    page,
    start,
}) => {
    const served = await start(house({ paused: true, working: [] }))
    await visit(page, served, 'apps/lunchbox')
    await expect(strip(page)).toHaveText('Everything is paused.')
    await button(page, 'Everything is paused.').click()
    await expect(sheet(page)).toContainText('Paused by you.')
    await expect(sheet(page)).toContainText('Your apps stay online.')
    await button(page, 'Resume').click()
    await expect(sheet(page)).not.toContainText('Paused by you.')
    await button(page, 'Back to the app').click()
    await expect(title(page)).toHaveText('Sign in with Google.')
})

test('a paused app says that nobody watches it, and starts again', async ({
    page,
    start,
}) => {
    const served = await start(house())
    await visit(page, served, 'apps/fern')
    await expect(strip(page)).toHaveText('Paused. Nobody is watching it.')
    await expect(button(page, 'Ask')).toHaveCount(0)
    await button(page, 'Start').click()
    await expect(strip(page)).not.toContainText('Paused')
    await expect(button(page, 'Ask')).toBeVisible()
})

test('a service that stops answering is said at once, the app kept', async ({
    page,
    start,
}) => {
    const served = await start(house())
    await visit(page, served, 'apps/lunchbox')
    await expect(title(page)).toHaveText('Sign in with Google.')
    await served.stopServer()
    await expect(strip(page)).toContainText('no longer answers.')
    await expect(title(page)).toHaveText('Lunchbox')
    await expect(button(page, 'Add it')).toHaveCount(0)
    await served.startServer()
    await expect(title(page)).toHaveText('Sign in with Google.')
})

test('no network is told apart from a stopped service', async ({
    page,
    context,
    start,
}) => {
    const served = await start(quiet())
    await visit(page, served, 'apps/lunchbox')
    await expect(strip(page)).toHaveText('Nothing needs you.')
    await context.setOffline(true)
    await expect(strip(page)).toHaveText('No connection.')
    await expect(title(page)).toHaveText('Lunchbox')
    await context.setOffline(false)
    await expect(strip(page)).toHaveText('Nothing needs you.')
})

test('the page opens by itself at what comes, without a reload', async ({
    page,
    start,
}) => {
    const served = await start(quiet())
    await visit(page, served, 'apps/tidyinvoice')
    await expect(strip(page)).toHaveText('Nothing needs you.')
    await expect(page).toHaveTitle(/^(?!\()/)
    const icon = page.locator('link[rel=icon]')
    const calm = await icon.getAttribute('href')
    await page.evaluate(() => Object.assign(window, { same: true }))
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
    await expect(title(page)).toHaveText('After how many days?')
    await expect(title(page)).toBeFocused()
    await expect(page).toHaveTitle(/^\(1\)/)
    expect(await icon.getAttribute('href')).not.toBe(calm)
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
    await visit(page, served, `changes/${id}`)
    await expect(page.getByText('Saved on this computer.')).toBeVisible()
    await expect(
        page.getByText('It is kept beside the folder on this computer'),
    ).toBeVisible()
    await expect(page.getByText(/Online since/)).toHaveCount(0)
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
    await expect(button(page, 'Undo')).toBeVisible()
})

test('a visitor without the key gets one door, and it opens', async ({
    browser,
    start,
}) => {
    const served = await start(quiet())
    const context = await browser.newContext({ extraHTTPHeaders: {} })
    const page = await context.newPage()
    await page.goto(served.url)
    await expect(page.locator('body')).not.toContainText('Lunchbox')
    await page.locator('input').fill(E2E_TOKEN)
    await page.getByRole('button').click()
    await expect(title(page)).toHaveText('Club Calendar')
    await context.close()
})

test('every page holds at 320 pixels with long names and forty apps', async ({
    page,
    start,
}) => {
    test.setTimeout(120_000)
    const long =
        'The Extraordinarily Long Named Neighbourhood Library Reservations Desk'
    const word = 'Donaudampfschifffahrtsgesellschaftskapitänsmützenabzeichen'
    const apps = [
        ...APPS.map((one, i) =>
            i === 0 ? { ...one, name: word }
            : i === 1 ? { ...one, name: long }
            : one,
        ),
        ...Array.from({ length: 36 }, (_unused, i) => ({
            id: `more${i}`,
            name: i % 2 ? `${long} ${i}` : `Shop ${i}`,
            focus: 'maintain' as const,
        })),
    ]
    const served = await start(house({ apps }))
    await page.setViewportSize({ width: 320, height: 640 })
    for (const path of [
        'apps/lunchbox',
        'apps/tidyinvoice',
        'apps/more1',
        ...SHEETS.map((name) => `apps/lunchbox?open=${name}`),
        'start/ai',
        'start/app',
        ...Object.values(served.ids).map((id) => `changes/${id}`),
    ]) {
        await visit(page, served, path)
        await expect(title(page).last()).toBeVisible()
        await noSideways(page)
    }
    await visit(page, served, 'apps/lunchbox?open=apps')
    await expect(
        sheet(page).locator('[aria-current], a[href^="#/apps/"]'),
    ).toHaveCount(40)
})

test('no page speaks of the inside', async ({ page, start }) => {
    test.setTimeout(120_000)
    const served = await start(house())
    const words =
        /\b(finding|watcher|detector|tier|policy|branch|pull request|merge|commit|lockfile|sandbox|test suite|CI)s?\b/i
    for (const path of [
        ...APPS.map(({ id }) => `apps/${id}`),
        ...SHEETS.map((name) => `apps/lunchbox?open=${name}`),
        'apps/tidyinvoice?open=done',
        'start/ai',
        'start/app',
        ...Object.values(served.ids).map((id) => `changes/${id}`),
    ]) {
        await visit(page, served, path)
        await expect(title(page).last()).toBeVisible()
        const about = button(page, 'What is this?')
        if (path.startsWith('changes/')) await about.click()
        expect(await page.locator('body').innerText()).not.toMatch(words)
    }
})

const LIMIT = /Claude reached the 60% you allow, goes on \w+day at \d+:\d+/
const TRUE_EVERYWHERE: [string, World, RegExp][] = [
    ['stopped at the allowance', { allowance: allowance(64) }, LIMIT],
    ['signed out', { ai: 'out' }, /It starts once you sign in to Claude\./],
    ['paused', { paused: true }, /It starts once you resume\./],
    [
        'the service stopped',
        { running: false },
        /It starts once maintain is started\./,
    ],
]
for (const [name, world, says] of TRUE_EVERYWHERE)
    test(`what was asked says what it waits for: ${name}`, async ({
        page,
        start,
    }) => {
        const served = await start(house({ working: [], ...world }))
        const response = await page.request.post(
            `${served.url}/api/projects/lunchbox/ask`,
            {
                headers: { 'x-maintain': '1', origin: served.url },
                data: { text: 'Print the week' },
            },
        )
        const { id } = (await response.json()) as { id: string }
        await visit(page, served, `changes/${id}`)
        await expect(title(page)).toHaveText('Print the week.')
        await expect(page.getByRole('main')).toContainText(says)
        await noSideways(page)
    })

test('clocks stop when nobody answers any more', async ({ page, start }) => {
    const served = await start(house())
    await visit(page, served, `changes/${served.ids.working}`)
    const step = page.getByRole('status').filter({ hasText: 'Making the' })
    await expect(step).toContainText('min')
    await served.stopServer()
    await expect(step).toHaveCount(0)
    await expect(button(page, 'Stop')).toHaveCount(0)
    await page.goto('about:blank')
})

test('on the smallest phone a question is on screen with its answers', async ({
    page,
    start,
}) => {
    const served = await start(house())
    await page.setViewportSize({ width: 320, height: 640 })
    await visit(page, served, 'apps/clubcalendar')
    await expect(title(page)).toBeInViewport({ ratio: 1 })
    for (const answer of ['Refuse it', 'Waiting list', 'Not now'])
        await expect(button(page, answer)).toBeInViewport({ ratio: 1 })
})

test('resuming from another window brings the question back', async ({
    page,
    start,
}) => {
    const served = await start(house({ paused: true, working: [] }))
    await visit(page, served, 'apps/lunchbox')
    await expect(strip(page)).toHaveText('Everything is paused.')
    await page.request.post(`${served.url}/api/home/resume`, {
        headers: { 'x-maintain': '1', origin: served.url },
    })
    await expect(title(page)).toHaveText('Sign in with Google.')
})

test('the keyboard starts on what is asked, and reaches nothing behind it', async ({
    page,
    start,
}) => {
    const served = await start(house())
    await visit(page, served, 'apps/lunchbox')
    await expect(title(page)).toBeFocused()
    const reached: string[] = []
    for (let i = 0; i < 4; i++) {
        await page.keyboard.press('Tab')
        reached.push(
            await page.evaluate(() =>
                (
                    document.activeElement?.closest('a, button')?.textContent
                    ?? ''
                ).trim(),
            ),
        )
    }
    expect(reached).toContain('Add it')
    expect(reached.join()).not.toMatch(/Open Lunchbox|Apps|Ask/)
})

test('the keyboard goes back to Ask once its sheet is closed', async ({
    page,
    start,
}) => {
    const served = await start(house())
    await visit(page, served, 'apps/lunchbox')
    await button(page, 'No thanks').click()
    await button(page, 'Close').click()
    await expect(strip(page)).toBeVisible()
    await button(page, 'Ask').focus()
    await expect(button(page, 'Ask')).toBeFocused()
    await page.keyboard.press('Enter')
    await expect(sheet(page).getByRole('textbox')).toBeFocused()
    await page.keyboard.press('Escape')
    await expect(sheet(page)).toHaveCount(0)
    await expect(button(page, 'Ask')).toBeFocused()
})

test('the strip hides neither end of the app’s page', async ({
    page,
    start,
}) => {
    const served = await start(quiet())
    await answering(page, '/api/projects/lunchbox', { picture: LONG })
    await visit(page, served, 'apps/lunchbox')
    const link = page.getByRole('link', { name: 'Open Lunchbox' })
    await expect
        .poll(async () => (await link.boundingBox())?.height ?? 0)
        .toBeGreaterThan(400)
    const bar = async () => (await page.locator('.dock').boundingBox())!
    const onPhone = (page.viewportSize()?.width ?? 0) < 700
    if (!onPhone) {
        const { y, height } = await bar()
        expect((await link.boundingBox())!.y).toBeGreaterThanOrEqual(
            y + height - 1,
        )
    }
    await page.evaluate(() => scrollTo(0, document.body.scrollHeight))
    await expect
        .poll(async () => {
            const { y, height } = (await link.boundingBox())!
            const end = onPhone ? (await bar()).y : page.viewportSize()!.height
            return y + height - end
        })
        .toBeLessThanOrEqual(1)
})

test('coming back to the tab, and a reload, keep the place in the page', async ({
    page,
    start,
}) => {
    const served = await start(quiet())
    await answering(page, '/api/projects/lunchbox', { picture: LONG })
    await visit(page, served, 'apps/lunchbox')
    await page.setViewportSize({
        width: page.viewportSize()!.width,
        height: 300,
    })
    const link = page.getByRole('link', { name: 'Open Lunchbox' })
    await expect
        .poll(async () => (await link.boundingBox())?.height ?? 0)
        .toBeGreaterThan(400)
    const place = () => page.evaluate(() => scrollY)
    await page.evaluate(() => scrollTo(0, 150))
    await expect.poll(place).toBe(150)
    const refreshed = page.waitForResponse(/\/api\/home$/)
    await page.evaluate(() =>
        document.dispatchEvent(new Event('visibilitychange')),
    )
    await refreshed
    await page.evaluate(() => new Promise(requestAnimationFrame))
    expect(await place()).toBe(150)
    await page.reload()
    await expect.poll(place).toBe(150)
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
    await visit(page, served, 'apps/test-notes?open=done')
    await expect(note).toBeVisible()
    await noSideways(page)

    renameSync(repo.remotePath as string, `${repo.remotePath}.away`)
    command(served, 'scan')
    await page.reload()
    await expect(sheet(page)).toContainText(
        /could not be reached\. Nothing is sent; it tries again /,
    )
    await expect(note).toHaveCount(0)
})

test('several questions come one at a time, and an app names the next that asks', async ({
    page,
    start,
}) => {
    const served = await start(
        house({ working: [], findings: { question: FINDINGS.question } }),
    )
    await visit(page, served, 'apps/lunchbox')
    await expect(strip(page)).toHaveText('Club Calendar has a question')
    await button(page, 'Club Calendar has a question').click()
    await expect(title(page)).toContainText('Two people can book')
    await page.goBack()
    await expect(title(page)).toHaveText('Lunchbox')
})
