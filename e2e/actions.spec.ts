import type { Page } from '@playwright/test'
import type { Change, Home, Project } from '../src/api/product.ts'
import { sortAs } from '../tests/world.ts'
import {
    APPS,
    FINDINGS,
    PICTURED,
    SMALL,
    type Served,
    type World,
    ago,
    answering,
    api,
    button,
    expect,
    house,
    noSideways,
    passed,
    sheet,
    strip,
    test,
    title,
    visit,
} from './support.ts'

const project = (served: Served, id = 'lunchbox') =>
    api<Project>(served, `/api/projects/${id}`)
const change = (served: Served, name: string) =>
    api<Change>(served, `/api/changes/${served.ids[name]}`)
const home = (served: Served) => api<Home>(served, '/api/home')
const alone = (...names: (keyof typeof FINDINGS)[]): World =>
    house({
        working: [],
        findings: Object.fromEntries(names.map((n) => [n, FINDINGS[n]])),
    })
const about = (page: Page) => button(page, 'What is this?').click()

const update = (app: string) => ({
    app,
    watcher: 'deps' as const,
    detector: 'deps/updates',
    title: 'Update the building blocks',
    fix: 'deterministic' as const,
    state: 'proposed' as const,
    branch: 'b',
    attempts: [
        {
            how: 'recipe' as const,
            outcome: 'proposed' as const,
            proofs: passed(12),
        },
    ],
})
const awake = APPS.map((app) => ({ ...app, paused: false }))

test('one yes sends the change on its way, and the page follows it to its undo', async ({
    page,
    start,
}) => {
    const served = await start(alone('ready'))
    const id = served.ids.ready as string
    await visit(page, served)
    await expect(title(page)).toHaveText('Sign in with Google.')
    await expect(page).toHaveTitle(/^\(1\) Lunchbox/)
    await button(page, 'Add it').click()
    await expect(strip(page)).toHaveText('Going online.')
    await expect(title(page)).toHaveText('Lunchbox')
    await expect
        .poll(async () => (await change(served, 'ready')).state)
        .toBe('going-online')
    await page.reload()
    await expect(strip(page)).toHaveText('Going online.')

    served.move(id, {
        state: 'merged',
        intent: null,
        mergedSha: 'b'.repeat(40),
        mergedAt: ago(0),
    })
    await expect(strip(page)).toHaveText('It is online.')
    await button(page, 'Undo').click()
    await button(page, /^(Put this back|Undo)$/)
        .and(page.locator(':not([inert] *)'))
        .click()
    await expect(strip(page)).toHaveText('Being put back.')
    expect((await change(served, 'ready')).state).toBe('undoing')
})

test('a change going online is stopped while it still can be, and is kept', async ({
    page,
    start,
}) => {
    const served = await start(alone('ready'))
    await visit(page, served)
    await button(page, 'Add it').click()
    await button(page, 'Stop').click()
    await expect(strip(page)).toHaveText('Stopped. Nothing changed.')
    expect((await change(served, 'ready')).state).toBe('refused')
    await button(page, 'Stopped. Nothing changed.').click()
    await expect(title(page)).toHaveText('You turned this down.')
    await expect(button(page, 'Bring it back')).toBeVisible()
})

test('a change opened again while it closes is all there', async ({
    page,
    start,
}) => {
    const served = await start(alone('ready'))
    await visit(page, served)
    await expect(title(page)).toHaveText('Sign in with Google.')
    await button(page, 'No thanks').click()
    await button(page, 'Close').click()
    await expect(title(page)).toHaveText('Lunchbox')
    await page.evaluate((id) => {
        location.hash = `#/changes/${id}`
    }, served.ids.ready)
    await expect(title(page)).toHaveText('You turned this down.')
    await expect(button(page, 'Bring it back')).toBeEnabled()
})

test('a change opened again in the very instant it closes is there', async ({
    page,
    start,
}) => {
    const served = await start(alone('ready'))
    await visit(page, served)
    await button(page, 'No thanks').click()
    await expect(title(page)).toHaveText('You turned this down.')
    // Both moves of the address happen before the page hears of either.
    await button(page, 'Close').evaluate((close: HTMLElement) => {
        const here = location.hash
        close.click()
        location.hash = here
    })
    await expect(title(page)).toHaveText('You turned this down.')
    await expect(button(page, 'Bring it back')).toBeEnabled()
    await button(page, 'Close').click()
    await expect(title(page)).toHaveText('Lunchbox')
})

test('what is put off leaves the page, and is one press away', async ({
    page,
    start,
}) => {
    const served = await start(alone('question'))
    await visit(page, served)
    await expect(title(page)).toContainText('Two people can book')
    await button(page, 'Not now').click()
    await expect(title(page)).toHaveText('Club Calendar')
    await expect(strip(page)).toHaveText('A question waits for you.')
    await page.reload()
    await expect(title(page)).toHaveText('Club Calendar')
    await button(page, 'See').click()
    await expect(title(page)).toContainText('Two people can book')
    await button(page, 'Waiting list').click()
    await expect(title(page)).toHaveText('Club Calendar')
    expect((await change(served, 'question')).question?.answer).toBe(
        'Waiting list',
    )
    expect((await home(served)).needsYou).toEqual([])
})

test('one yes puts the same update online on every app, or on the chosen ones', async ({
    page,
    start,
}) => {
    const served = await start({
        apps: awake,
        findings: Object.fromEntries(awake.map(({ id }) => [id, update(id)])),
    })
    await visit(page, served, 'apps/lunchbox')
    await expect(title(page)).toHaveText('It should look the same.')
    await expect(page.getByRole('main')).toContainText('Ready on 4 apps:')
    await expect(button(page, 'Update all 4')).toBeVisible()
    await button(page, 'Choose').click()
    await sheet(page).getByRole('checkbox', { name: 'Fern' }).uncheck()
    await sheet(page).getByRole('checkbox', { name: 'Lunchbox' }).uncheck()
    await noSideways(page)
    await button(page, 'Update 2').click()
    await expect(sheet(page)).toHaveCount(0)
    await expect
        .poll(async () => (await home(served)).needsYou[0]?.same.length)
        .toBe(1)
    await visit(page, served, 'apps/lunchbox')
    await button(page, 'Update all 2').click()
    await expect.poll(async () => (await home(served)).needsYou).toEqual([])
})

test('two updates of one app are counted as updates, not as apps', async ({
    page,
    start,
}) => {
    const served = await start({
        apps: awake,
        findings: { small: update('lunchbox'), big: update('lunchbox') },
    })
    await visit(page, served, 'apps/lunchbox')
    await expect(page.getByRole('main')).toContainText(
        '2 updates like it are ready.',
    )
    await button(page, 'Update all 2').click()
    await expect.poll(async () => (await home(served)).needsYou).toEqual([])
})

test('twenty things waiting come one at a time, all told in one list', async ({
    page,
    start,
}) => {
    const served = await start({
        apps: awake,
        findings: {
            ...Object.fromEntries(awake.map(({ id }) => [id, update(id)])),
            ...Object.fromEntries(
                Array.from({ length: 16 }, (_, i) => [
                    `n${i}`,
                    {
                        ...FINDINGS.ready,
                        title: `Wish ${i}`,
                        change: { what: `Wish ${i}`, why: 'You asked for it.' },
                    },
                ]),
            ),
        },
    })
    await visit(page, served, 'apps/lunchbox')
    await expect(title(page)).toHaveCount(1)
    await button(page, '17 things wait for you').click()
    await expect(title(page).last()).toHaveText('20 things wait for you.')
    await expect(sheet(page)).toContainText('Safe to answer together')
    await expect(sheet(page).getByRole('link', { name: /^Wish / })).toHaveCount(
        16,
    )
    await noSideways(page)
    await sheet(page)
        .getByRole('button', { name: /^Update the building blocks/ })
        .click()
    await expect(button(page, 'Update 4')).toBeVisible()
    await visit(page, served, 'apps/lunchbox?open=waiting')
    await sheet(page)
        .getByRole('link', { name: /^Wish 7/ })
        .click()
    await expect(title(page)).toHaveText('Wish 7.')
    await button(page, 'No thanks').click()
    await expect
        .poll(async () => (await change(served, 'n7')).state)
        .toBe('refused')
})

test('what was done is one tap away, and undone from there', async ({
    page,
    start,
}) => {
    const served = await start(alone('online'))
    await visit(page, served, 'apps/tidyinvoice')
    await button(page, 'Nothing needs you.').click()
    await sheet(page)
        .getByRole('link', { name: /^.*Closed a security hole/ })
        .click()
    await expect(title(page)).toHaveText(
        'Closed a security hole in the PDF export.',
    )
    await expect(page.getByRole('main')).toContainText(
        /You can undo this until/,
    )
    await button(page, 'Undo').click()
    await expect(strip(page)).toHaveText('Being put back.')
    expect((await change(served, 'online')).state).toBe('undoing')
})

test('back after a month, the page says what was done meanwhile', async ({
    page,
    start,
}) => {
    const served = await start(alone('online'))
    await answering(page, '/api/home', { doneSince: ago(31 * 24 * 60) })
    await visit(page, served, 'apps/tidyinvoice')
    await expect(sheet(page)).toContainText('31 days away.')
    await expect(sheet(page)).toContainText('Closed a security hole')
    await noSideways(page)
    await button(page, 'Back to the app').click()
    await page.reload()
    await expect(strip(page)).toHaveText('Nothing needs you.')
    await expect(sheet(page)).toHaveCount(0)
})

test('how it works stays in the settings', async ({ page, start }) => {
    const served = await start(alone('online'))
    await visit(page, served, 'apps/lunchbox?open=settings')
    await button(page, 'How it works').click()
    await expect(sheet(page).getByRole('term')).toHaveText([
        'What it does alone',
        'What it asks you',
        'When it stops',
        'How to undo',
    ])
    await expect(sheet(page)).toContainText(
        'For all your apps together, Claude stops once 60% of your plan’s week is used.',
    )
})

test('the AI, its allowance and its stop are in the settings', async ({
    page,
    start,
}) => {
    const served = await start(house({ working: [] }))
    await visit(page, served, 'apps/lunchbox?open=settings')
    await button(page, /^Who does the work/).click()
    await expect(sheet(page)).toContainText('Claude, your Max plan')
    await expect(sheet(page)).toContainText('sam@example.org')
    await expect(sheet(page)).toContainText('38% of your plan’s week is used.')
    const mark = page.getByRole('slider')
    await mark.focus()
    for (let i = 0; i < 4; i++) await page.keyboard.press('ArrowRight')
    await expect(sheet(page)).toContainText(
        'It stops once 80% is used, for all your apps together.',
    )
    await expect
        .poll(async () => (await home(served)).ai.stopAtPercent)
        .toBe(80)
    await button(page, 'Pause everything').click()
    await expect(sheet(page)).toContainText('Everything is paused.')
    expect((await home(served)).status.paused).toBe(true)
    await button(page, 'Back to the app').click()
    await button(page, 'Start').click()
    await expect(strip(page)).not.toContainText('paused')
    expect((await home(served)).status.paused).toBe(false)
})

test('the work goes to the other AI, or to a key with its daily limit', async ({
    page,
    start,
}) => {
    const served = await start({ ...house(), codex: 'absent' })
    await visit(page, served, 'apps/lunchbox?open=ai')
    await button(page, 'Sign in to ChatGPT').click()
    await expect(sheet(page)).toContainText('is not installed')
    await button(page, 'Not now').click()
    served.ai('key', 'codex')
    await expect(sheet(page)).toContainText(
        'ChatGPT is ready too, on your API key.',
    )
    await button(page, 'Use ChatGPT').click()
    await expect(sheet(page)).toContainText('$0 spent today.')
    await expect(sheet(page)).toContainText('It stops for the day at $5.')
    await expect(page.getByRole('slider')).toHaveCount(0)
    const limit = page.getByRole('textbox', {
        name: 'Most it may cost in a day, in dollars',
    })
    await limit.fill('a lot')
    await button(page, 'Change limit').click()
    await expect(sheet(page).getByRole('alert')).toContainText(
        'Write an amount in dollars',
    )
    await limit.fill('7,50')
    await limit.press('Enter')
    await expect(sheet(page)).toContainText('It stops for the day at $7.50.')
    expect((await home(served)).ai).toMatchObject({
        engine: 'codex',
        billing: 'key',
        dailyUsd: 7.5,
    })
    await button(page, 'Use Claude').click()
    await expect(page.getByRole('slider')).toBeVisible()
    expect((await home(served)).ai.engine).toBe('claude')
})

test('the web address of an app is corrected or removed', async ({
    page,
    start,
}) => {
    const served = await start(house())
    const url = async () => (await project(served)).url
    await visit(page, served, 'apps/lunchbox?open=address')
    const field = page.getByRole('textbox', { name: 'Web address' })
    await field.fill('not an address')
    await field.press('Enter')
    await expect(sheet(page)).toContainText('This is not a web address.')
    const before = await url()
    await field.fill('http://localhost:1')
    await field.press('Enter')
    await expect(sheet(page)).toContainText('localhost:1 could not be opened.')
    expect(await url()).toBe(before)
    await noSideways(page)
    await button(page, 'Keep it').click()
    await expect(sheet(page)).toHaveCount(0)
    expect(await url()).toContain('localhost:1')
    await visit(page, served, 'apps/lunchbox?open=address')
    await field.fill('')
    await field.press('Enter')
    await expect(sheet(page)).toHaveCount(0)
    expect(await url()).toBeNull()
    await visit(page, served, 'apps/lunchbox?open=settings')
    await expect(button(page, /Its web address.*Not given/)).toBeVisible()
})

test('the settings hold with text twice as large', async ({ page, start }) => {
    const served = await start(house())
    for (const open of ['settings', 'job', 'done', 'rules']) {
        await visit(page, served, `apps/lunchbox?open=${open}`)
        await expect(sheet(page)).toBeVisible()
        await page.evaluate(() => {
            document.documentElement.style.fontSize = '200%'
        })
        await noSideways(page)
    }
})

test('an app changes job, rules and what goes online alone', async ({
    page,
    start,
}) => {
    const served = await start(house())
    await visit(page, served, 'apps/lunchbox?open=settings')
    await page.getByRole('radio', { name: /^Everything/ }).check()
    await expect
        .poll(async () => (await project(served)).freedom)
        .toBe('everything')
    await page.getByRole('radio', { name: /^Nothing/ }).check()
    await expect.poll(async () => (await project(served)).freedom).toBe('ask')

    await button(page, /^Its job/).click()
    await expect(page.getByRole('radio', { name: /^Build/ })).toBeChecked()
    await page.getByRole('radio', { name: /^Fix/ }).check()
    await expect.poll(async () => (await project(served)).focus).toBe('fix')
    await page.goBack()
    await expect(sheet(page)).toHaveCount(0)

    await visit(page, served, 'apps/lunchbox?open=settings')
    await button(page, 'Pause Lunchbox').click()
    await expect(strip(page)).toHaveText('Paused. Nobody is watching it.')
    expect((await project(served)).state).toBe('paused')
    await button(page, 'Start').click()
    await expect.poll(async () => (await project(served)).pausedAt).toBeNull()
})

test('rules are added, changed and removed by keyboard alone', async ({
    page,
    start,
}) => {
    const served = await start(house())
    const rules = async () => (await project(served)).rules
    await visit(page, served, 'apps/lunchbox?open=rules')
    await page.getByLabel('New rule').fill('Never change the logo')
    await page.keyboard.press('Enter')
    await expect
        .poll(rules)
        .toEqual(['The week starts on Monday', 'Never change the logo'])
    await expect(page.getByLabel('New rule')).toHaveValue('')
    await button(page, 'Edit: The week starts on Monday').press('Enter')
    await page
        .getByLabel('Rule', { exact: true })
        .fill('The week starts on Sunday')
    await page.keyboard.press('Enter')
    await expect
        .poll(async () => (await rules())[0])
        .toBe('The week starts on Sunday')
    const edit = button(page, 'Edit: The week starts on Sunday')
    await expect(edit).toBeFocused()
    await edit.press('Enter')
    await page.getByLabel('Rule', { exact: true }).fill(' ')
    await page.keyboard.press('Enter')
    await expect(sheet(page)).toContainText('A rule cannot be empty')
    await expect(edit).toBeFocused()
    expect(await rules()).toHaveLength(2)
    await button(page, 'Remove: Never change the logo').press('Enter')
    await expect.poll(rules).toEqual(['The week starts on Sunday'])
    const last = button(page, 'Remove: The week starts on Sunday')
    await expect(last).toBeFocused()
    await page.keyboard.press('Enter')
    await expect(page.getByLabel('New rule')).toBeFocused()
    expect(await rules()).toEqual([])
})

test('an answer asked before a removal does not bring the rule back', async ({
    page,
    start,
}) => {
    const served = await start(house())
    await visit(page, served, 'apps/lunchbox?open=rules')
    const remove = button(page, 'Remove: The week starts on Monday')
    await expect(remove).toBeVisible()
    let release = (): void => {}
    const released = new Promise<void>((resolve) => (release = resolve))
    let asked = 0
    let read = false
    // The first question gets what was true before, but late; later ones, nothing.
    await page.route('**/api/projects/lunchbox', async (route) => {
        if (asked++ > 0) return
        const before = await route.fetch()
        read = true
        await released
        await route.fulfill({ response: before })
    })
    await page.evaluate(() =>
        document.dispatchEvent(new Event('visibilitychange')),
    )
    await expect.poll(() => read).toBe(true)
    await remove.press('Enter')
    await expect(remove).toHaveCount(0)
    const late = page.waitForResponse('**/api/projects/lunchbox')
    release()
    await (await late).finished()
    await page.evaluate(
        () =>
            new Promise((done) =>
                requestAnimationFrame(() => requestAnimationFrame(done)),
            ),
    )
    await expect(remove).toHaveCount(0, { timeout: 0 })
})

test('what is asked is said back first, then made and followed', async ({
    page,
    start,
}) => {
    const served = await start(house({ findings: {}, working: [] }))
    await visit(page, served, 'apps/lunchbox')
    await button(page, 'Ask').click()
    const box = page.getByLabel('Your question or change')
    await box.fill('Print the week')
    await page.reload()
    await expect(box).toHaveValue('Print the week')
    await box.press('Enter')
    await expect(title(page).last()).toHaveText(
        'You want this done: “Print the week”',
    )
    expect((await project(served)).coming).toEqual([])
    await button(page, 'Change the words').click()
    await expect(box).toHaveValue('Print the week')
    await button(page, 'Ask').click()
    await button(page, 'Make it').click()
    await expect(strip(page)).toHaveText('It will be made soon.')
    const [asked] = (await project(served)).coming
    expect(asked?.what).toBe('Print the week')

    served.work('lunchbox')
    served.move(asked?.id as string, {
        state: 'fixing',
        change: { step: 'changing', stepStartedAt: ago(3) },
    })
    await expect(strip(page)).toHaveText('Being made.')
    await visit(page, served, 'apps/lunchbox?open=done')
    await sheet(page).getByRole('link', { name: 'Print the week' }).click()
    await expect(title(page)).toHaveText('Print the week.')
})

test('a question about the app is answered, and nothing is made', async ({
    page,
    start,
}) => {
    const served = await start(house({ findings: {}, working: [] }))
    sortAs(served.home, {
        kind: 'answer',
        text: 'Eleven people booked this week.',
        harm: 'none',
    })
    await visit(page, served, 'apps/lunchbox?open=ask')
    await page.getByLabel('Your question or change').fill('How many booked?')
    await page.keyboard.press('Enter')
    await expect(title(page).last()).toHaveText('How many booked?')
    await expect(title(page).last()).toBeFocused()
    await expect(sheet(page)).toContainText('Eleven people booked this week.')
    await expect(button(page, 'Make it')).toHaveCount(0)
    expect((await project(served)).coming).toEqual([])
})

test('what would hurt the customers is refused in words, and nothing is made', async ({
    page,
    start,
}) => {
    const served = await start(house({ findings: {}, working: [] }))
    sortAs(served.home, { kind: 'dangerous', text: '', harm: 'erases' })
    await visit(page, served, 'apps/lunchbox?open=ask')
    await page.getByLabel('Your question or change').fill('Delete everyone')
    await page.keyboard.press('Enter')
    await expect(title(page).last()).toHaveText('No, and nothing was changed.')
    await expect(sheet(page)).toContainText('would erase what your customers')
    await expect(sheet(page)).toContainText('You asked: “Delete everyone”.')
    await expect(button(page, 'Make it')).toHaveCount(0)
    expect((await project(served)).coming).toEqual([])
})

test('what the AI could not read is kept in the box', async ({
    page,
    start,
}) => {
    const served = await start(house({ findings: {}, working: [], ai: 'out' }))
    await visit(page, served, 'apps/lunchbox?open=ask')
    const box = page.getByLabel('Your question or change')
    await box.fill('Print the week')
    await box.press('Enter')
    await expect(sheet(page).getByRole('alert')).toContainText('signed out')
    await expect(box).toHaveValue('Print the week')
})

test('an idea is only made on a yes, and leaves on a no', async ({
    page,
    start,
}) => {
    const served = await start(alone('idea'))
    await visit(page, served, 'apps/lunchbox')
    await expect(strip(page)).toHaveText('Nothing needs you.')
    await button(page, 'Nothing needs you.').click()
    await sheet(page)
        .getByRole('link', { name: 'Let people share their week with a link' })
        .click()
    await expect(button(page, 'Make it')).toBeVisible()
    await button(page, 'No thanks').click()
    await button(page, 'Close').click()
    await expect(strip(page)).toBeVisible()
    expect((await change(served, 'idea')).state).toBe('refused')
})

test('a question takes an answer in one’s own words', async ({
    page,
    start,
}) => {
    const served = await start(house())
    await visit(page, served, 'apps/clubcalendar')
    await page.getByLabel('Answer in your own words').fill('Ask them both')
    await button(page, 'Answer').click()
    await expect(page.getByLabel('Answer in your own words')).toHaveCount(0)
    expect((await change(served, 'question')).question?.answer).toBe(
        'Ask them both',
    )
})

test('what could not be made says so, gives a note, and is tried again', async ({
    page,
    context,
    start,
}) => {
    await context.grantPermissions(['clipboard-read', 'clipboard-write'])
    const served = await start(house())
    await visit(page, served, 'apps/tidyinvoice')
    await expect(title(page)).toHaveText(
        '“Update the payment page” didn’t work.',
    )
    await expect(page.getByRole('main')).toContainText('Nothing was changed.')
    await button(page, 'Copy the note').click()
    await expect(button(page, 'Copied')).toBeVisible()
    expect(await page.evaluate(() => navigator.clipboard.readText())).toContain(
        'Tidy Invoice: Update the payment page.',
    )
    await button(page, 'Try again').click()
    await expect(strip(page)).toHaveText('It will be made soon.')
    expect((await change(served, 'tried')).failure).toBeNull()
})

test('what could not be made is given up, and still found', async ({
    page,
    start,
}) => {
    const served = await start(house())
    await visit(page, served, 'apps/tidyinvoice')
    await button(page, 'Give up on it').click()
    await expect(strip(page)).toBeVisible()
    expect((await change(served, 'tried')).state).toBe('refused')
    await visit(page, served, 'apps/tidyinvoice?open=done')
    await expect(sheet(page)).toContainText('Update the payment page')
})

test('a change waiting for tomorrow’s tries is not told as a look', async ({
    page,
    start,
}) => {
    const anHourAgo = ago(60)
    const served = await start(
        house({
            working: [],
            findings: {
                spent: {
                    ...FINDINGS.tried,
                    state: 'dismissed',
                    attempts: Array.from({ length: 60 }, () => ({
                        how: 'agent' as const,
                        outcome: 'failed_gate' as const,
                        startedAt: anHourAgo,
                        finishedAt: anHourAgo,
                    })),
                },
                held: {
                    app: 'tidyinvoice',
                    watcher: 'deps',
                    fix: 'agent',
                    title: 'Update the invoice list',
                    change: {
                        what: 'Update the invoice list',
                        why: 'A newer version keeps it safe.',
                    },
                },
            },
        }),
    )
    await visit(page, served, 'apps/tidyinvoice?open=done')
    await expect(sheet(page)).toContainText('tries are used up')
    await expect(sheet(page)).not.toContainText('It looks for problems again')
})

test('what the AI did is for someone who builds apps, two presses away', async ({
    page,
    start,
}) => {
    const served = await start(house())
    await visit(page, served, 'apps/lunchbox')
    await expect(page.locator('body')).not.toContainText('maintain/google')
    await about(page)
    await expect(page.getByRole('main')).toContainText(
        'people forget their password',
    )
    await button(page, 'Details for someone who builds apps').click()
    await expect(sheet(page)).toContainText('maintain/google')
    await expect(sheet(page)).toContainText('of your plan’s week')
    await noSideways(page)
    await page.getByRole('link', { name: 'Read what it did' }).click()
    await expect(title(page).last()).toHaveText('What Claude did')
    await expect(page.getByText('I start with the sign-in page.')).toBeVisible()
    await expect(page.getByText('src/pages/sign-in.svelte')).toBeVisible()
    await expect(page.getByText('echo done')).toBeHidden()
    await page.getByText('2 lines typed').click()
    await expect(page.getByText('echo done')).toBeVisible()
    await noSideways(page)
    await page.getByRole('link', { name: 'Sign in with Google' }).click()
    await expect(button(page, 'Add it')).toBeVisible()
    await visit(page, served, `changes/${served.ids.ready}/runs/999`)
    await expect(sheet(page)).toContainText('This record no longer exists.')
})

const SAYS = {
    title: 'Nobody can pay since 9:02',
    body: 'The repair is ready.',
    advice: 'yes',
    what: 'The payment company changed its rules.',
    ifNo: 'Nobody can pay until it is repaired.',
}

test('the page opens at the place of the change, and the repair goes up into it', async ({
    page,
    start,
}) => {
    const served = await start(
        house({ apps: PICTURED, working: [], findings: { small: SMALL } }),
    )
    await answering(page, `/api/changes/${served.ids.small}`, {
        says: SAYS,
        kind: 'repair',
    })
    await visit(page, served, 'apps/lunchbox')
    await expect(title(page)).toHaveText('Nobody can pay since 9:02.')
    await expect(page.getByRole('main')).toContainText('Our advice: repair it.')
    const piece = page.getByRole('img', { name: 'Lunchbox, with this change' })
    await expect(piece).toBeInViewport()
    const { width, height } = (await piece.boundingBox())!
    expect(width / height).toBeGreaterThan(4)
    await expect(button(page, 'Repair it')).toBeInViewport({ ratio: 1 })
    await noSideways(page)
    await about(page)
    await expect(page.getByRole('main')).toContainText(
        'Nobody can pay until it is repaired.',
    )
    await button(page, 'Repair it').click()
    await expect(strip(page)).toHaveText('Going online.')
    await expect(piece).toHaveCount(0)
    expect((await change(served, 'small')).state).toBe('going-online')
})

test('a change seen on phones alone keeps a phone’s width, its button on the first screen', async ({
    page,
    start,
}) => {
    const phones = {
        ...SMALL,
        change: {
            ...SMALL.change,
            afterPicture: 'phones-after-whole.png',
        },
    }
    const served = await start(
        house({ apps: PICTURED, working: [], findings: { phones } }),
    )
    await visit(page, served, 'apps/lunchbox')
    const piece = page.getByRole('img', { name: 'Lunchbox, with this change' })
    await expect(piece).toBeInViewport()
    expect((await piece.boundingBox())!.width).toBeLessThanOrEqual(390)
    await expect(button(page, 'Add it')).toBeInViewport({ ratio: 1 })
    await noSideways(page)
    expect((await change(served, 'phones')).proof).toContain(
        'It changes what is seen on a phone.',
    )
    await button(page, 'Add it').click()
    await expect(piece).toHaveCount(0)
    await noSideways(page)
})

test('a change nobody can see stands alone in the page, with its words', async ({
    page,
    start,
}) => {
    // Two pictures that do not differ: no place to open at.
    const same = {
        ...SMALL,
        change: {
            ...SMALL.change,
            afterPicture: SMALL.change.beforePicture,
        },
    }
    const served = await start(house({ working: [], findings: { same } }))
    await visit(page, served, 'apps/lunchbox')
    await expect(title(page)).toHaveText('Sign in with Google.')
    await expect(page.getByRole('main').getByRole('img')).toHaveCount(0)
    for (const name of ['Add it', 'No thanks'])
        await expect(button(page, name)).toBeInViewport({ ratio: 1 })
    await noSideways(page)
})

test('the app’s picture opens the real app, and words stand in when there is none', async ({
    page,
    start,
}) => {
    const served = await start(house({ findings: {}, working: [] }))
    await visit(page, served, 'apps/lunchbox')
    const link = page.getByRole('link', { name: 'Open Lunchbox' })
    await expect(link).toHaveAttribute('href', 'https://lunchbox.example')
    await expect(link).toHaveAttribute('target', '_blank')
    await expect(title(page)).toHaveText('Lunchbox')
    await visit(page, served, 'apps/clubcalendar')
    await expect(page.getByRole('main')).toContainText(
        'Its picture comes once it has been opened.',
    )
    await expect(page.getByRole('main').getByRole('link')).toHaveCount(0)
})

test('what was tried is said, and what did not work is named', async ({
    page,
    start,
}) => {
    const opened = async (ok: boolean, checks = ok): Promise<void> => {
        const at = ago(5)
        const tried = JSON.stringify({
            page: { at, ok },
            checks: { at, ok: checks },
        })
        const served = await start(
            house({
                findings: {},
                working: [],
                meta: { 'tried:lunchbox': tried },
            }),
        )
        await visit(page, served, 'apps/lunchbox')
    }
    await opened(true)
    await expect(strip(page)).toHaveText(/^Everything works\. Checked at /)
    await button(page, /^Everything works/).click()
    await expect(sheet(page).getByRole('listitem')).toHaveText([
        'Your first page opened',
        'The checks your app came with passed',
    ])
    await opened(false)
    await expect(strip(page)).toHaveText('Your first page did not open.')
    await opened(true, false)
    const failed = 'The checks your app came with failed.'
    await expect(strip(page)).toHaveText(failed)
    await button(page, failed).click()
    await expect(sheet(page).getByRole('heading', { level: 1 })).toHaveText(
        failed,
    )
    await expect(sheet(page).getByRole('listitem')).toHaveText([
        'Your first page opened',
        /Did not work:\s+The checks your app came with failed/,
    ])
})

test('a setting an app lacks is given, then changed or removed', async ({
    page,
    start,
}) => {
    const served = await start(
        house({
            findings: {},
            working: [],
            meta: {
                'start:clubcalendar': JSON.stringify({
                    at: new Date().toISOString(),
                    key: 'seed',
                    trouble: { why: null, setting: 'BOOKING_API_KEY' },
                }),
            },
        }),
    )
    const stored = async () => (await project(served, 'clubcalendar')).settings
    await visit(page, served, 'apps/clubcalendar')
    await expect(strip(page)).toHaveText(
        'It cannot start: something is missing.',
    )
    await button(page, 'See').click()
    await expect(sheet(page)).toContainText(
        'Club Calendar cannot start without BOOKING_API_KEY.',
    )
    const value = page.getByLabel('Value of BOOKING_API_KEY')
    await expect(value).toBeFocused()
    await value.fill('TEST-value-123')
    await button(page, 'Save').click()
    await expect(sheet(page)).toHaveCount(0)
    await expect(strip(page)).not.toContainText('It cannot start')
    expect(await stored()).toEqual(['BOOKING_API_KEY'])
    await visit(page, served, 'apps/clubcalendar?open=settings')
    await button(page, /^What it needs to start/).click()
    await expect(sheet(page)).not.toContainText('TEST-value-123')
    await button(page, 'Change BOOKING_API_KEY').click()
    await value.fill('TEST-other')
    await value.press('Enter')
    await expect(button(page, 'Change BOOKING_API_KEY')).toBeVisible()
    await button(page, 'Remove BOOKING_API_KEY').click()
    await expect.poll(stored).toEqual([])
})

test('a change says it could not be opened, and that the app gave orders', async ({
    page,
    start,
}) => {
    const unopened =
        'It could not be opened to be looked at until MAPS_API_KEY is set.'
    const told = (name: string, detail: string) => ({
        name,
        ok: true,
        level: 'not-run' as const,
        detail,
        durationMs: 0,
    })
    const served = await start({
        apps: APPS,
        findings: {
            ready: {
                ...FINDINGS.ready,
                attempts: [
                    {
                        how: 'agent',
                        outcome: 'proposed',
                        proofs: [
                            ...passed(3),
                            told('start:unopened', unopened),
                            told('planted', ''),
                        ],
                    },
                ],
            },
        },
    })
    await visit(page, served, 'apps/lunchbox')
    await expect(page.getByText(unopened)).toBeVisible()
    await expect(
        page.getByText('tried to give the AI orders of its own'),
    ).toBeVisible()
    await expect(button(page, 'Add it')).toBeInViewport()
})

test('a computer that cannot keep the work apart gets its options to copy', async ({
    page,
    start,
}) => {
    const served = await start(house())
    const options =
        '--security-opt seccomp=seccomp.json --security-opt systempaths=unconfined'
    const { status } = await home(served)
    await answering(page, '/api/home', {
        status: {
            ...status,
            stoppedBecause: 'blocked',
            head: 'No change can be made yet.',
            line: 'This container is not allowed to keep the work away from your files. Create it again with these options of docker run:',
            command: options,
        },
    })
    await visit(page, served, 'apps/lunchbox')
    await expect(strip(page)).toHaveText('No change can be made yet.')
    await button(page, 'See').click()
    await expect(sheet(page).locator('code')).toHaveText(options)
    await noSideways(page)
})

test('a change being made is stopped from the page', async ({
    page,
    start,
}) => {
    const served = await start(house())
    const id = served.ids.working as string
    await visit(page, served, `changes/${id}`)
    await button(page, 'Stop').click()
    await expect(button(page, 'Stopping')).toBeDisabled()
    await noSideways(page)
    served.move(id, { state: 'dismissed' })
    await expect(button(page, 'Bring it back')).toBeVisible()
})

test('an app is removed after one question', async ({ page, start }) => {
    const served = await start(house())
    await visit(page, served, 'apps/tidyinvoice?open=settings')
    await button(page, 'Remove Tidy Invoice').click()
    await expect(sheet(page)).toContainText('its files')
    await expect(button(page, 'Keep it')).toBeFocused()
    await noSideways(page)
    await page.keyboard.press('Enter')
    await expect(sheet(page)).toHaveCount(0)
    expect((await home(served)).apps).toHaveLength(4)
    await visit(page, served, 'apps/tidyinvoice?open=remove')
    await button(page, 'Remove it').click()
    await expect(sheet(page)).toHaveCount(0)
    await expect(title(page)).not.toHaveText('Tidy Invoice')
    expect((await home(served)).apps.map(({ id }) => id)).not.toContain(
        'tidyinvoice',
    )
    await visit(page, served, 'apps/tidyinvoice')
    await expect(title(page)).toHaveText('This app is not here any more.')
    await page.getByRole('link', { name: 'Back to your apps' }).click()
    await expect(title(page)).not.toHaveText(/not here/)
})

test('one app leads to another, and each keeps its own address', async ({
    page,
    start,
}) => {
    const served = await start(house({ findings: {}, working: [] }))
    await visit(page, served, 'apps/lunchbox')
    await button(page, 'Apps').click()
    await expect(sheet(page).locator('[aria-current=page]')).toHaveText(
        /Lunchbox/,
    )
    await sheet(page)
        .getByRole('link', { name: /^Tidy Invoice/ })
        .click()
    await expect(title(page)).toHaveText('Tidy Invoice')
    await expect(sheet(page)).toHaveCount(0)
    await page.reload()
    await expect(title(page)).toHaveText('Tidy Invoice')
    await visit(page, served)
    await expect(title(page)).toHaveText('Tidy Invoice')
})

test('a sheet covers the app without moving it sideways, and Back lowers it', async ({
    page,
    start,
}) => {
    const served = await start(house({ findings: {}, working: [] }))
    await visit(page, served, 'apps/lunchbox')
    const link = page.getByRole('link', { name: 'Open Lunchbox' })
    const at = (await link.boundingBox())?.x
    await button(page, 'Ask').click()
    await expect(sheet(page)).toBeVisible()
    expect((await link.boundingBox())?.x).toBe(at)
    await page.goBack()
    await expect(sheet(page)).toHaveCount(0)
    await expect(title(page)).toHaveText('Lunchbox')
})

test('every target can be pressed with a thumb', async ({
    page,
    start,
    isMobile,
}) => {
    test.skip(!isMobile, 'a mouse needs less')
    test.setTimeout(120_000)
    const served = await start(house())
    const small = () =>
        page.locator('a, button, input, textarea, summary').evaluateAll((all) =>
            all
                .filter((one) => one.checkVisibility())
                .filter((one) => !one.closest('[inert]'))
                .map((one) => {
                    const box = (
                        one.closest('label') ?? one
                    ).getBoundingClientRect()
                    return { box, name: one.textContent?.trim() }
                })
                .filter(
                    ({ box }) =>
                        Math.round(box.height) < 40
                        || Math.round(box.width) < 40,
                )
                .map(({ name, box }) => `${name} ${box.width}x${box.height}`),
        )
    const places = [
        ...APPS.map(({ id }) => `apps/${id}`),
        ...[
            'done',
            'settings',
            'job',
            'rules',
            'address',
            'ai',
            'apps',
            'ask',
            'waiting',
            'remove',
        ].map((name) => `apps/lunchbox?open=${name}`),
        ...Object.values(served.ids).map((id) => `changes/${id}`),
    ]
    for (const path of places) {
        await visit(page, served, path)
        await expect(title(page).last()).toBeVisible()
        expect(await small(), path).toEqual([])
    }
})

test('with motion off, nothing moves; with it on, the page ends in the same place', async ({
    page,
    start,
}) => {
    for (const reducedMotion of ['reduce', 'no-preference'] as const) {
        await page.emulateMedia({ reducedMotion })
        const served = await start(alone('question'))
        await visit(page, served, 'apps/clubcalendar')
        await expect(title(page)).toContainText('Two people can book')
        await button(page, 'Not now').click()
        const moving = await page.evaluate(
            () =>
                document
                    .getAnimations()
                    .filter(
                        (each) =>
                            Number(
                                each.effect?.getComputedTiming().duration ?? 0,
                            ) > 150,
                    ).length,
        )
        if (reducedMotion === 'reduce') expect(moving).toBe(0)
        await expect(page.locator('.gap')).toHaveCount(0)
        await expect(title(page)).toHaveText('Club Calendar')
    }
})
