import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import type { Locator, Page } from '@playwright/test'
import type { Home, Project } from '../src/api/product.ts'
import {
    ago,
    allowance,
    api,
    button,
    expect,
    makeFolder,
    onGithub,
    noSideways,
    passed,
    strip,
    test,
} from './support.ts'

async function tabTo(page: Page, target: Locator): Promise<void> {
    for (let i = 0; i < 40; i++) {
        if (await target.evaluate((node) => node === document.activeElement))
            return
        await page.keyboard.press('Tab')
    }
    throw new Error('The keyboard never reached it')
}

async function press(
    page: Page,
    target: Locator,
    key = 'Enter',
): Promise<void> {
    await expect(target).toBeVisible()
    await tabTo(page, target)
    await page.keyboard.press(key)
}

const heading = (page: Page, name: string | RegExp) =>
    page.getByRole('heading', { level: 1, name })

test('a newcomer goes from nothing to an undone change, first run by keyboard alone', async ({
    page,
    start,
}) => {
    const served = await start({ allowance: allowance(12) })
    makeFolder(served, 'garden-diary')
    makeFolder(served, 'recipe-box')

    await page.goto(served.url)
    await expect(heading(page, 'An AI looks after your apps.')).toBeVisible()
    await expect(page.getByText('Nothing goes online without')).toBeVisible()
    await expect(
        page.getByRole('heading', { name: 'Which AI does the work?' }),
    ).toBeVisible()
    await expect(
        page.getByText('Your Max plan, nothing more to pay'),
    ).toBeVisible()
    await noSideways(page)
    await press(page, page.getByRole('button', { name: 'Use Claude' }))

    await expect(heading(page, 'Which app should it look after?')).toBeVisible()
    await press(
        page,
        page.getByRole('radio', { name: /^garden-diary/ }),
        'Space',
    )
    await tabTo(page, page.getByLabel('Its web address, if it has one'))
    await page.keyboard.type('http://localhost:1')
    await noSideways(page)
    await press(page, page.getByRole('button', { name: 'Choose garden-diary' }))
    await expect(
        page.getByText(/^localhost:1 could not be opened\./),
    ).toBeVisible()
    await noSideways(page)
    await press(
        page,
        page.getByRole('button', { name: 'Keep it, and choose garden-diary' }),
    )

    await expect(heading(page, 'What is its job?')).toBeVisible()
    await page.getByRole('radio', { name: /^Maintain/ }).focus()
    for (let i = 0; i < 2; i++) await page.keyboard.press('ArrowDown')
    await expect(page.getByRole('radio', { name: /^Build/ })).toBeChecked()
    await press(page, page.getByRole('link', { name: 'See the plan' }))

    await expect(heading(page, 'Nothing has started yet.')).toBeVisible()
    await expect(page.getByRole('listitem').first()).toHaveText(
        'Do what you ask for before anything else',
    )
    await noSideways(page)
    expect((await api<Home>(served, '/api/home')).apps).toEqual([])
    await expect(page.locator('main')).toContainText(
        'It makes 5 changes a day at most, besides what you ask for.',
    )
    await page
        .getByLabel('Something it must never do? Only if you like')
        .fill('Never remove a photo')
    await press(
        page,
        page.getByRole('button', { name: 'Start looking after garden-diary' }),
    )

    await expect(heading(page, 'garden-diary')).toBeVisible()
    await expect(strip(page)).toBeVisible()
    const [app] = (await api<Home>(served, '/api/home')).apps
    expect(app).toMatchObject({
        name: 'garden-diary',
        focus: 'build',
        freedom: 'ask',
    })
    expect(app?.url).toContain('localhost:1')

    await button(page, 'Ask').click()
    await page
        .getByLabel('Your question or change')
        .fill('A list of what to water')
    await page.keyboard.press('Enter')
    await button(page, 'Make it').click()
    await expect(strip(page)).toHaveText('It will be made soon.')

    const project = await api<Project>(served, `/api/projects/${app?.id}`)
    const id = project.coming[0]?.id as string
    served.work(app?.id as string)
    served.move(id, {
        state: 'fixing',
        change: { step: 'changing', stepStartedAt: ago(3) },
    })
    await button(page, 'Being made.').click()
    await expect(page.getByText('Making the change')).toBeVisible()
    served.move(id, { say: 'Reading the page of the plants' })
    await expect(page.getByText('Reading the page of the plants')).toBeVisible()

    served.move(id, {
        state: 'proposed',
        change: { what: 'A list of what to water today' },
        attempts: [{ how: 'agent', outcome: 'proposed', proofs: passed(7) }],
    })
    await expect(heading(page, 'A list of what to water today.')).toBeVisible()
    await button(page, 'What is this?').click()
    await expect(page.getByText(/its 7 checks pass/)).toBeVisible()
    await button(page, 'Add it').click()
    await expect(strip(page)).toHaveText('Going online.')

    served.move(id, {
        state: 'merged',
        intent: null,
        mergedSha: 'b'.repeat(40),
        mergedAt: ago(0),
    })
    await expect(strip(page)).toHaveText('It is online.')
    await button(page, 'Undo').click()
    await expect(page.getByText(/You can undo this until/)).toBeVisible()
    await page.getByRole('main').getByRole('button', { name: 'Undo' }).click()
    await expect(strip(page)).toHaveText('Being put back.')

    served.move(id, {
        state: 'reverted',
        intent: null,
        change: { undoneAt: ago(0) },
    })
    await expect(strip(page)).toHaveText('Put back as it was.')
})

test('the page sees by itself that the AI is signed in', async ({
    page,
    start,
}) => {
    const served = await start({ ai: 'out' })
    await page.goto(served.url)
    await expect(page.getByText('claude auth login')).toBeVisible()
    await expect(page.getByRole('button', { name: 'Use Claude' })).toHaveCount(
        0,
    )
    served.ai('in')
    await expect(page.getByRole('button', { name: 'Use Claude' })).toBeVisible()
})

test('either AI can be chosen, and a missing one says how to get it', async ({
    page,
    start,
}) => {
    const served = await start({ ai: 'absent' })
    await page.goto(served.url)
    const list = page.getByRole('radiogroup', { name: 'Your AI' })
    await expect(list.getByRole('radio', { name: /^Claude/ })).toBeChecked()
    await expect(page.getByText('claude.ai/install.sh')).toBeVisible()
    await list.getByRole('radio', { name: /^Codex/ }).click()
    await expect(page.getByText('codex/install.sh')).toBeVisible()
    served.ai('out', 'codex')
    await expect(page.getByText('codex login')).toBeVisible()
    served.ai('in', 'codex')
    await expect(
        page.getByText('Your Plus plan, nothing more to pay.'),
    ).toBeVisible()
    await noSideways(page)
    await page.getByRole('button', { name: 'Use Codex', exact: true }).click()
    await expect(heading(page, 'Which app should it look after?')).toBeVisible()
    expect((await api<Home>(served, '/api/home')).ai).toMatchObject({
        engine: 'codex',
        connected: true,
    })
})

test('no app found and a wrong folder both say what to do', async ({
    page,
    start,
}) => {
    const served = await start({})
    await page.goto(`${served.url}/#/start/app`)
    await expect(
        page.getByText('No app was found on this computer.'),
    ).toBeVisible()
    await page
        .getByLabel('Or paste its folder, or its GitHub address')
        .fill('/nowhere')
    await page.getByRole('button', { name: 'Use it' }).click()
    await expect(
        page.getByText('This folder does not exist on this computer.'),
    ).toBeVisible()
    const empty = join(served.home.path, 'empty')
    mkdirSync(join(empty, '.git'), { recursive: true })
    for (const folder of ['/tmp', empty]) {
        await page
            .getByLabel('Or paste its folder, or its GitHub address')
            .fill(folder)
        await page.getByRole('button', { name: 'Use it' }).click()
        await expect(
            page.getByText(/^This folder keeps no history of its changes/),
        ).toBeVisible()
        await expect(
            heading(page, 'Which app should it look after?'),
        ).toBeVisible()
    }
    await noSideways(page)
    makeFolder(served, 'recipe-box')
    await page
        .getByLabel('Or paste its folder, or its GitHub address')
        .fill('~/recipe-box')
    await page.getByRole('button', { name: 'Use it' }).click()
    await expect(heading(page, 'What is its job?')).toBeVisible()
})

test('an app comes from GitHub, once signed in, and nothing starts before Start', async ({
    page,
    start,
}) => {
    const served = await start({})
    onGithub(served, 'plant-diary')
    await page.goto(`${served.url}/#/start/app`)
    await page.getByRole('button', { name: 'GitHub', exact: true }).click()
    await expect(page.getByText('gh auth login')).toBeVisible()
    served.github(true)
    const apps = page.getByRole('radiogroup', { name: 'Your apps' })
    await expect(apps.locator('label')).toHaveText([/plant-diary/, /bus-times/])
    await noSideways(page)
    await apps.getByRole('radio', { name: /^bus-times/ }).click()
    await page.getByRole('button', { name: 'Choose bus-times' }).click()
    await expect(
        page.getByText(/^This app could not be copied\./),
    ).toBeVisible()
    await apps.getByRole('radio', { name: /^plant-diary/ }).click()
    await expect(page.getByLabel(/^Its web address/)).toHaveValue(
        'https://plants.example',
    )
    await page.getByRole('button', { name: 'Choose plant-diary' }).click()
    await expect(heading(page, 'What is its job?')).toBeVisible()
    expect((await api<Home>(served, '/api/home')).apps).toEqual([])
    await page.goto(`${served.url}/#/start/app`)
    await page
        .getByRole('radiogroup', { name: 'Your apps' })
        .getByRole('radio', { name: /^plant-diary/ })
        .click()
    await page.getByRole('button', { name: 'Choose plant-diary' }).click()
    await page.getByRole('radio', { name: /^Fix/ }).click()
    await page.getByRole('link', { name: 'See the plan' }).click()
    await page
        .getByRole('button', { name: 'Start looking after plant-diary' })
        .click()
    await expect(heading(page, 'plant-diary')).toBeVisible()
    const [app] = (await api<Home>(served, '/api/home')).apps
    expect(app).toMatchObject({ name: 'plant-diary', focus: 'fix' })
    expect(app?.url).toContain('plants.example')
})

test('a pasted GitHub address is copied and chosen', async ({
    page,
    start,
}) => {
    const served = await start({})
    onGithub(served, 'plant-diary')
    await page.goto(`${served.url}/#/start/app`)
    const paste = page.getByLabel('Or paste its folder, or its GitHub address')
    await paste.fill('not an address')
    await paste.press('Enter')
    await expect(page.getByText(/^This is not an address/)).toBeVisible()
    await page.getByRole('button', { name: 'GitHub', exact: true }).click()
    await expect(page.getByText(/^This is not an address/)).toHaveCount(0)
    await expect(paste).toHaveValue('')
    await paste.fill('https://github.com/sam/plant-diary')
    await paste.press('Enter')
    await expect(heading(page, 'What is its job?')).toBeVisible()
    await page.reload()
    await page.getByRole('radio', { name: /^Maintain/ }).click()
    await page.getByRole('link', { name: 'See the plan' }).click()
    await expect(page.getByRole('listitem').first()).toBeVisible()
})

test('without an AI the plan says so, and still starts', async ({
    page,
    start,
}) => {
    const served = await start({ ai: 'absent' })
    makeFolder(served, 'garden-diary')
    await page.goto(served.url)
    await expect(page.getByText('Claude Code is not installed')).toBeVisible()
    await page.getByRole('link', { name: 'Go on without it for now' }).click()
    await page.getByRole('radio', { name: /^garden-diary/ }).click()
    await page.getByRole('button', { name: 'Choose garden-diary' }).click()
    await page.getByRole('radio', { name: /^Maintain/ }).click()
    await page.getByRole('link', { name: 'See the plan' }).click()
    await expect(page.getByText('Claude is not connected yet')).toBeVisible()
    await page.getByRole('button', { name: /^Start looking after/ }).click()
    await expect(strip(page)).toHaveText('Claude is not connected.')
})

test('a plan that takes long says so, and only the last job chosen counts', async ({
    page,
    start,
}) => {
    const served = await start({})
    makeFolder(served, 'garden-diary')
    const held = Promise.withResolvers<void>()
    await page.route(/api\/setup\?.*focus=build/, async (route) => {
        await held.promise
        await route.continue()
    })
    await page.goto(`${served.url}/#/start/app`)
    await page.getByRole('radio', { name: /^garden-diary/ }).click()
    await page.getByRole('button', { name: 'Choose garden-diary' }).click()
    await page.getByRole('radio', { name: /^Build/ }).click()
    await page.getByRole('link', { name: 'See the plan' }).click()
    await expect(page.getByText(/^Looking at garden-diary/)).toBeVisible()
    const go = page.getByRole('button', { name: /^Start looking after/ })
    await expect(go).toBeDisabled()
    await page.getByRole('link', { name: 'Its job' }).click()
    await page.getByRole('radio', { name: /^Fix/ }).click()
    await page.getByRole('link', { name: 'See the plan' }).click()
    await expect(
        page.getByText('Repair them, and add nothing new'),
    ).toBeVisible()
    held.resolve()
    await expect(go).toBeEnabled()
    await expect(page.getByRole('listitem').first()).not.toHaveText(
        'Do what you ask for before anything else',
    )
})

test('the app to choose is only ever one of the list', async ({
    page,
    start,
}) => {
    const served = await start({})
    makeFolder(served, 'garden-diary')
    onGithub(served, 'plant-diary')
    served.github(true)
    await page.goto(`${served.url}/#/start/app`)
    await page.getByRole('radio', { name: /^garden-diary/ }).click()
    const choose = page.getByRole('button', { name: /^Choose/ })
    await expect(choose).toHaveText(/garden-diary/)
    await page.getByRole('button', { name: 'GitHub', exact: true }).click()
    await expect(page.getByRole('radio', { name: /^bus-times/ })).toBeVisible()
    await expect(choose).toHaveCount(0)
})
