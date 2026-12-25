import type { Page } from '@playwright/test'
import type { Change, Home, Project } from '../src/api/product.ts'
import {
    APPS,
    FINDINGS,
    api,
    expect,
    house,
    noSideways,
    passed,
    test,
} from './support.ts'

const sheet = (page: Page) => page.getByRole('dialog')
const lunchbox = '/#/apps/lunchbox'

test('home decides one thing at a time', async ({ page, start }) => {
    const served = await start(house())
    const { ids } = served
    const home = () => api<Home>(served, '/api/home')
    const change = (name: string) =>
        api<Change>(served, `/api/changes/${ids[name]}`)
    await page.goto(served.url)
    const need = page.getByRole('region', { name: 'Needs you' })
    await expect(page.getByRole('heading', { level: 1 })).toContainText(
        'Three things need you.',
    )
    await expect(page).toHaveTitle(/^\(3\)/)
    await expect(need).toContainText('Sign in with Google')
    await need.getByRole('button', { name: 'Next' }).click()
    await need.getByRole('button', { name: 'Waiting list' }).click()
    await expect(need).toContainText('Sign in with Google')
    expect((await change('question')).question?.answer).toBe('Waiting list')

    await need.getByRole('button', { name: 'Next' }).click()
    await expect(need).toContainText('the payment page did not open')
    await need.getByRole('button', { name: 'Previous' }).click()
    await expect(page.getByRole('heading', { level: 1 })).toContainText(
        'Two things need you.',
    )
    expect((await home()).needsYou.map((n) => n.changeId).toSorted()).toEqual(
        [ids.ready, ids.tried].toSorted(),
    )

    await need.getByRole('link', { name: 'Look and decide' }).click()
    await expect(page.getByText('Before', { exact: true })).toBeVisible()
    await page.getByRole('button', { name: 'Not this' }).click()
    await expect
        .poll(async () => (await home()).needsYou.map((n) => n.changeId))
        .toEqual([ids.tried])
    await expect(page).toHaveTitle(/^\(1\)/)
})

test('one yes puts the same change online on every app, or on the chosen ones', async ({
    page,
    start,
}) => {
    const apps = APPS.map((app) => ({ ...app, paused: false }))
    const served = await start({
        apps,
        findings: Object.fromEntries(
            apps.map((app) => [
                app.id,
                {
                    app: app.id,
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
                },
            ]),
        ),
    })
    await page.goto(served.url)
    await expect(page.getByRole('heading', { level: 1 })).toContainText(
        'One thing needs you.',
    )
    const need = page.getByRole('region', { name: 'Needs you' })
    await expect(need).toContainText('4 apps: Update the building blocks.')
    await expect(page.locator('[data-calls=true]')).toHaveCount(0)
    await need.getByRole('button', { name: 'Choose' }).click()
    await sheet(page).getByRole('checkbox', { name: 'Fern' }).uncheck()
    await sheet(page).getByRole('checkbox', { name: 'Lunchbox' }).uncheck()
    await noSideways(page)
    await sheet(page)
        .getByRole('button', { name: 'Put it online on 2 apps' })
        .click()
    await expect(sheet(page)).toHaveCount(0)
    await expect(need).toContainText('2 apps: Update the building blocks.')
    await need.getByRole('button', { name: 'Yes to all 2' }).click()
    await expect(need).toHaveCount(0)
})

test('two updates of one app are counted as updates, not as apps', async ({
    page,
    start,
}) => {
    const update = {
        app: APPS[0]!.id,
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
    }
    const served = await start({
        apps: APPS.map((app) => ({ ...app, paused: false })),
        findings: { small: update, big: update },
    })
    const name = APPS[0]!.name
    await page.goto(served.url)
    const need = page.getByRole('region', { name: 'Needs you' })
    await expect(need).toContainText(
        `${name}, 2 updates: Update the building blocks.`,
    )
    await need.getByRole('button', { name: 'Choose' }).click()
    await expect(sheet(page)).toContainText('Untick what to leave as it is.')
    await expect(
        sheet(page).getByRole('button', { name: 'Put 2 updates online' }),
    ).toBeVisible()
    await page.goto(`${served.url}/#/apps/${APPS[0]!.id}`)
    await page.reload()
    await expect(
        page.getByRole('button', { name: '1 more update like it' }).first(),
    ).toBeVisible()
    await page.goto(served.url)
    await need.getByRole('button', { name: 'Yes to all 2' }).click()
    await expect(need).toHaveCount(0)
})

test('what was done since the last visit is one tap away, with Undo', async ({
    page,
    start,
}) => {
    const served = await start(house())
    await page.goto(served.url)
    await page.getByRole('button', { name: /^What was done since/ }).click()
    await expect(sheet(page)).toContainText(
        'Closed a security hole in the PDF export',
    )
    await sheet(page).getByRole('button', { name: 'Undo' }).click()
    await expect(sheet(page)).toContainText('Being undone.')
    expect(
        await api<Change>(served, `/api/changes/${served.ids.online}`),
    ).toMatchObject({ state: 'undoing' })
    await page.keyboard.press('Escape')
    await expect(sheet(page)).toHaveCount(0)
    await expect(
        page.getByRole('button', { name: /^What was done since/ }),
    ).toBeFocused()
})

test('how it works stays one tap away from home', async ({ page, start }) => {
    const served = await start(house())
    await page.goto(served.url)
    const how = page.getByRole('button', { name: 'How it works' })
    await how.click()
    await expect(sheet(page).getByRole('term')).toHaveText([
        'What it does alone',
        'What it asks you',
        'When it stops',
        'How to undo',
    ])
    await expect(sheet(page)).toContainText(
        'For all your apps together, Claude stops once 60% of your plan’s week is used.',
    )
    await page.keyboard.press('Escape')
    await expect(how).toBeFocused()
    await page.goto(`${served.url}/#/start/ai`)
    await expect(
        page.getByRole('heading', {
            level: 1,
            name: 'Which AI does the work?',
        }),
    ).toBeVisible()
})

test('the AI, its allowance and its stop are behind the corner', async ({
    page,
    start,
}) => {
    const served = await start(house())
    await page.goto(served.url)
    await page.getByRole('button', { name: 'Claude, your Max plan' }).click()
    await expect(sheet(page)).toContainText('sam@example.org')
    await expect(sheet(page)).toContainText('38% of your plan’s week is used.')
    const mark = page.getByRole('slider')
    await mark.focus()
    for (let i = 0; i < 4; i++) await page.keyboard.press('ArrowRight')
    await expect(sheet(page)).toContainText(
        'It stops once 80% is used, for all your apps together.',
    )
    await expect
        .poll(
            async () => (await api<Home>(served, '/api/home')).ai.stopAtPercent,
        )
        .toBe(80)
    await page.getByRole('button', { name: 'Pause everything' }).click()
    await expect(page.getByText('Everything is paused.')).toBeVisible()
    expect((await api<Home>(served, '/api/home')).status.paused).toBe(true)
    await page.getByRole('button', { name: 'Close' }).click()
    await page.getByRole('button', { name: 'Resume' }).click()
    await expect(page.getByRole('heading', { level: 1 })).toContainText(
        'Running.',
    )
    expect((await api<Home>(served, '/api/home')).status.paused).toBe(false)
})

test('the work goes to the other AI, or to a key with its daily limit', async ({
    page,
    start,
}) => {
    const served = await start({ ...house(), codex: 'absent' })
    await page.goto(served.url)
    await page.getByRole('button', { name: 'Claude, your Max plan' }).click()
    await page.getByRole('button', { name: 'Use Codex' }).click()
    await expect(sheet(page)).toContainText('Codex is not installed')
    served.ai('key', 'codex')
    await expect(sheet(page)).toContainText(
        'Codex is ready too, on your API key.',
    )
    await page.getByRole('button', { name: 'Use Codex' }).click()
    await expect(sheet(page)).toContainText('$0 spent today.')
    await expect(sheet(page)).toContainText('It stops for the day at $5.')
    await expect(page.getByRole('slider')).toHaveCount(0)
    const limit = page.getByRole('textbox', {
        name: 'Most it may cost in a day, in dollars',
    })
    await limit.fill('a lot')
    await page.getByRole('button', { name: 'Change limit' }).click()
    await expect(sheet(page).getByRole('alert')).toContainText(
        'Write an amount in dollars',
    )
    await limit.fill('7,50')
    await limit.press('Enter')
    await expect(sheet(page)).toContainText('It stops for the day at $7.50.')
    expect((await api<Home>(served, '/api/home')).ai.dailyUsd).toBe(7.5)
    expect((await api<Home>(served, '/api/home')).ai).toMatchObject({
        engine: 'codex',
        billing: 'key',
    })
    await page.getByRole('button', { name: 'Use Claude' }).click()
    await expect(page.getByRole('slider')).toBeVisible()
    expect((await api<Home>(served, '/api/home')).ai.engine).toBe('claude')
})

test('the web address of an app is corrected or removed', async ({
    page,
    start,
}) => {
    const served = await start(house())
    const url = async () =>
        (await api<Home>(served, '/api/home')).apps.find(
            (app) => app.id === 'lunchbox',
        )?.url
    await page.goto(`${served.url}/#/apps/lunchbox?open=settings`)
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
    await page.getByRole('button', { name: 'Keep it' }).click()
    await expect(sheet(page)).toHaveCount(0)
    expect(await url()).toContain('localhost:1')
    await page.getByRole('button', { name: /^Its settings/ }).click()
    await field.fill('')
    await field.press('Enter')
    await expect(
        page.getByRole('button', {
            name: 'Its settings Web address not given',
        }),
    ).toBeVisible()
    expect(await url()).toBeNull()
})

test('the jobs keep their words whole with text twice as large', async ({
    page,
    start,
}) => {
    const served = await start(house())
    await page.goto(`${served.url}${lunchbox}`)
    const jobs = page
        .getByRole('group', { name: 'Its job' })
        .getByRole('button')
    await expect(jobs).toHaveCount(4)
    await page.evaluate(() => {
        document.documentElement.style.fontSize = '200%'
    })
    const lines = await jobs.evaluateAll((buttons) =>
        buttons.map((button) => {
            const words = document.createRange()
            words.selectNodeContents(button)
            return words.getClientRects().length
        }),
    )
    expect(lines).toEqual([1, 1, 1, 1])
    await noSideways(page)
})

test('an app changes job, rules and what goes online alone', async ({
    page,
    start,
}) => {
    const served = await start(house())
    const project = () => api<Project>(served, '/api/projects/lunchbox')
    await page.goto(`${served.url}${lunchbox}`)
    const job = page.getByRole('group', { name: 'Its job' })
    await expect(job.getByRole('button', { name: 'Build' })).toHaveAttribute(
        'aria-pressed',
        'true',
    )
    await job.getByRole('button', { name: 'Fix' }).click()
    await expect(
        page.getByText('Looks for bugs and repairs them.'),
    ).toBeVisible()
    await expect.poll(async () => (await project()).focus).toBe('fix')
    await job.getByRole('button', { name: 'Paused' }).click()
    await expect(page.getByText(/^Paused by you since/)).toBeVisible()
    expect((await project()).state).toBe('paused')
    await job.getByRole('button', { name: 'Build' }).click()
    await expect.poll(async () => (await project()).pausedAt).toBeNull()

    await page.getByRole('button', { name: /^Your rules/ }).click()
    await page.getByLabel('New rule').fill('Never change the logo')
    await page.getByRole('button', { name: 'Add', exact: true }).click()
    await expect
        .poll(async () => (await project()).rules)
        .toEqual(['The week starts on Monday', 'Never change the logo'])
    await page
        .getByRole('button', { name: 'Edit: The week starts on Monday' })
        .click()
    await page
        .getByLabel('Rule', { exact: true })
        .fill('The week starts on Sunday')
    await page.getByRole('button', { name: 'Save' }).click()
    await expect
        .poll(async () => (await project()).rules[0])
        .toBe('The week starts on Sunday')
    const edit = page.getByRole('button', {
        name: 'Edit: The week starts on Sunday',
    })
    await expect(edit).toBeFocused()
    await edit.click()
    await page.getByLabel('Rule', { exact: true }).fill(' ')
    await page.getByRole('button', { name: 'Save' }).click()
    await expect(sheet(page)).toContainText('A rule cannot be empty')
    await expect(edit).toBeFocused()
    expect((await project()).rules).toHaveLength(2)
    await page
        .getByRole('button', { name: 'Remove: Never change the logo' })
        .click()
    await expect
        .poll(async () => (await project()).rules)
        .toEqual(['The week starts on Sunday'])
    const last = page.getByRole('button', {
        name: 'Remove: The week starts on Sunday',
    })
    await expect(last).toBeFocused()
    await page.keyboard.press('Enter')
    await expect(page.getByLabel('New rule')).toBeFocused()
    await page.keyboard.press('Escape')

    await page.getByRole('button', { name: /^Before going online/ }).click()
    await expect(sheet(page)).toContainText('New features go online too.')
    await page.getByRole('radio', { name: /^Everything alone/ }).check()
    await expect.poll(async () => (await project()).freedom).toBe('everything')
    await page.keyboard.press('Escape')
    await expect(
        page.getByRole('button', { name: /^Before going online/ }),
    ).toContainText('Everything alone')
})

test('asking, refusing an idea and reading what was done', async ({
    page,
    start,
}) => {
    const served = await start(house())
    const project = (id: string) => api<Project>(served, `/api/projects/${id}`)
    await page.goto(`${served.url}${lunchbox}`)
    await page.getByLabel('Ask for something').fill('Print the week')
    await page.getByLabel('Ask for something').press('Enter')
    await expect(
        page.getByText(/^In line\.|^It starts in a moment\./),
    ).toBeVisible()
    expect((await project('lunchbox')).coming.map((c) => c.what)).toContain(
        'Print the week',
    )
    await page.getByRole('button', { name: /^Coming up/ }).click()
    await expect(sheet(page)).toContainText('Print the week')
    await expect(sheet(page)).toContainText('An idea, waiting for your yes')
    await sheet(page).getByRole('button', { name: 'No' }).click()
    await expect(sheet(page)).not.toContainText('share their week')
    expect(
        await api<Change>(served, `/api/changes/${served.ids.idea}`),
    ).toMatchObject({ state: 'refused' })

    await page.goto(`${served.url}/#/apps/tidyinvoice?open=done`)
    await expect(sheet(page)).toContainText('Closed a security hole')
    await expect(sheet(page)).not.toContainText('Nothing was changed.')
    await page.goto(`${served.url}/#/apps/tidyinvoice`)
    await expect(page.locator('body')).toContainText('Nothing was changed.')
})

test('a question takes an answer in one’s own words', async ({
    page,
    start,
}) => {
    const served = await start(house())
    const path = `/api/changes/${served.ids.question}`
    await page.goto(`${served.url}/#/changes/${served.ids.question}`)
    await page.getByLabel('Answer in your own words').fill('Ask them both')
    await page.getByRole('button', { name: 'Answer', exact: true }).click()
    await expect(page.getByLabel('Answer in your own words')).toHaveCount(0)
    expect((await api<Change>(served, path)).question?.answer).toBe(
        'Ask them both',
    )
})

test('a change that did not work can be tried again', async ({
    page,
    start,
}) => {
    const served = await start(house())
    await page.goto(`${served.url}/#/changes/${served.ids.tried}`)
    await expect(page.getByText('Nothing was changed.')).toBeVisible()
    await page.getByRole('button', { name: 'Try again' }).click()
    await expect(
        page.getByText(/^In line\.|^It starts in a moment\./),
    ).toBeVisible()
    expect(
        (await api<Change>(served, `/api/changes/${served.ids.tried}`)).failure,
    ).toBeNull()
})

test('a change waiting for tomorrow’s tries is not told as a look', async ({
    page,
    start,
}) => {
    const anHourAgo = new Date(Date.now() - 3_600_000).toISOString()
    const served = await start({
        ...house(),
        findings: {
            ...FINDINGS,
            spent: {
                ...FINDINGS.tried,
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
    })
    await page.goto(`${served.url}/#/apps/tidyinvoice`)
    await expect(page.getByRole('heading', { level: 1 })).toBeVisible()
    await expect(page.locator('body')).not.toContainText(
        'It looks for problems again',
    )
    await page.getByRole('button', { name: /^Coming up/ }).click()
    await expect(sheet(page)).toContainText('tries are used up')
    await expect(sheet(page)).not.toContainText('it looks over')
})

test('a change shows its pictures large and its technical details closed', async ({
    page,
    start,
}) => {
    const served = await start(house())
    await page.goto(`${served.url}/#/changes/${served.ids.ready}`)
    await expect(
        page.getByRole('button', { name: 'Put it online' }),
    ).toBeInViewport()
    await expect(
        page.getByText(/Undo on this page puts your app back/),
    ).toBeInViewport()
    await expect(page.getByText('maintain/google')).toBeHidden()
    await page.getByText('Technical details').click()
    await expect(page.getByText('maintain/google')).toBeVisible()
    await expect(page.getByText('of your plan’s week')).toBeVisible()
    await noSideways(page)
    await page.getByRole('button', { name: /this change After$/ }).click()
    await expect(sheet(page).getByRole('img')).toHaveCount(2)
    await page.goBack()
    await expect(sheet(page)).toHaveCount(0)
})

test('what the AI did is read on a page of its own, and back', async ({
    page,
    start,
}) => {
    const served = await start(house())
    await page.goto(`${served.url}/#/changes/${served.ids.ready}`)
    await page.getByText('Technical details').click()
    await page.getByRole('link', { name: 'Read what it did' }).click()
    await expect(
        page.getByRole('heading', { level: 1, name: 'What Claude did' }),
    ).toBeFocused()
    await expect(page.getByText('I start with the sign-in page.')).toBeVisible()
    await expect(page.getByText('src/pages/sign-in.svelte')).toBeVisible()
    await expect(page.getByText('echo done')).toBeHidden()
    await page.getByText('2 lines typed').click()
    await expect(page.getByText('echo done')).toBeVisible()
    await noSideways(page)
    await page.getByRole('link', { name: 'Sign in with Google' }).click()
    await expect(
        page.getByRole('button', { name: 'Put it online' }),
    ).toBeVisible()
    await page.goto(`${served.url}/#/changes/${served.ids.ready}/runs/999`)
    await expect(page.getByText('This record no longer exists.')).toBeVisible()
})

test('a small change opens on its part, the whole page one tap away', async ({
    page,
    start,
}) => {
    const change = {
        ...FINDINGS.ready.change,
        beforePicture: 'small-before-whole.png',
        afterPicture: 'small-after-whole.png',
    }
    const served = await start(
        house({
            findings: {
                seen: { ...FINDINGS.ready, change },
                same: {
                    ...FINDINGS.ready,
                    title: 'Tidy the code',
                    change: {
                        ...change,
                        afterPicture: 'small-before-whole.png',
                    },
                },
            },
        }),
    )
    await page.goto(`${served.url}/#/changes/${served.ids.seen}`)
    const picture = page.getByRole('img', { name: /after this change$/ })
    await expect
        .poll(async () => {
            const box = await picture.boundingBox()
            return (box?.width ?? 0) > 1000
        })
        .toBe(true)
    const pane = page.getByRole('button', { name: /this change After$/ })
    const [shown, whole] = [
        await pane.boundingBox(),
        await picture.boundingBox(),
    ]
    const button = {
        x: (whole?.x ?? 0) + ((whole?.width ?? 0) * 960) / 1280,
        y: (whole?.y ?? 0) + ((whole?.height ?? 0) * 620) / 800,
    }
    expect(button.x).toBeGreaterThan(shown?.x ?? 0)
    expect(button.x).toBeLessThan((shown?.x ?? 0) + (shown?.width ?? 0))
    expect(button.y).toBeGreaterThan(shown?.y ?? 0)
    expect(button.y).toBeLessThan((shown?.y ?? 0) + (shown?.height ?? 0))
    await noSideways(page)
    await pane.click()
    await expect(sheet(page).getByRole('img')).toHaveCount(2)
    await expect(sheet(page)).toContainText('Before, with what changed framed')
    await expect(sheet(page).locator('.mark').first()).toBeInViewport()

    await page.goto(`${served.url}/#/changes/${served.ids.same}`)
    await expect(
        page.getByText('Nothing you can see has changed.'),
    ).toBeVisible()
    await expect(page.getByText('Before', { exact: true })).toHaveCount(0)
})

test('a setting an app lacks is given on its page, then changed or removed', async ({
    page,
    start,
}) => {
    const served = await start({
        ...house(),
        meta: {
            'start:clubcalendar': JSON.stringify({
                at: new Date().toISOString(),
                key: 'seed',
                trouble: { why: null, setting: 'BOOKING_API_KEY' },
            }),
        },
    })
    const stored = async () =>
        (await api<Project>(served, '/api/projects/clubcalendar')).settings
    await page.goto(`${served.url}/#/apps/clubcalendar`)
    await expect(
        page.getByText('It cannot start until BOOKING_API_KEY is set.'),
    ).toBeVisible()
    await page.getByLabel('Value of BOOKING_API_KEY').fill('TEST-value-123')
    await page.getByRole('button', { name: 'Save' }).click()
    await expect(page.getByText('It cannot start until')).toHaveCount(0)
    expect(await stored()).toEqual(['BOOKING_API_KEY'])
    await page.getByRole('button', { name: /^Its settings/ }).click()
    await expect(sheet(page)).not.toContainText('TEST-value-123')
    await page.getByRole('button', { name: 'Change BOOKING_API_KEY' }).click()
    await page.getByLabel('New value of BOOKING_API_KEY').fill('TEST-other')
    await page.getByLabel('New value of BOOKING_API_KEY').press('Enter')
    await expect(
        page.getByRole('button', { name: 'Change BOOKING_API_KEY' }),
    ).toBeVisible()
    await page.getByRole('button', { name: 'Remove BOOKING_API_KEY' }).click()
    await expect.poll(stored).toEqual([])
})

test('a change says it could not be opened, and that the app gave orders', async ({
    page,
    start,
}) => {
    const unopened =
        "It could not be opened to be looked at until MAPS_API_KEY is set, which you can add on the app's page."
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
                            {
                                name: 'start:unopened',
                                ok: true,
                                level: 'not-run',
                                detail: unopened,
                                durationMs: 0,
                            },
                            {
                                name: 'planted',
                                ok: true,
                                level: 'not-run',
                                detail: '',
                                durationMs: 0,
                            },
                        ],
                    },
                ],
            },
        },
    })
    await page.goto(`${served.url}/#/changes/${served.ids.ready}`)
    await expect(page.getByText(unopened)).toBeVisible()
    await expect(
        page.getByText('tried to give the AI orders of its own'),
    ).toBeVisible()
    await expect(
        page.getByRole('button', { name: 'Put it online' }),
    ).toBeInViewport()
})

test('a container that cannot keep the work apart gets its options to copy', async ({
    page,
    start,
}) => {
    const served = await start(house())
    const options =
        '--security-opt seccomp=seccomp.json --security-opt systempaths=unconfined'
    await page.route('**/api/home', async (route) => {
        const body = (await (await route.fetch()).json()) as Home
        await route.fulfill({
            json: {
                ...body,
                status: {
                    ...body.status,
                    stoppedBecause: 'blocked',
                    head: 'No change can be made yet.',
                    line: 'This container is not allowed to keep the work away from your files. Create it again with these options of docker run:',
                    command: options,
                },
            },
        })
    })
    await page.goto(served.url)
    await expect(page.getByRole('heading', { level: 1 })).toContainText(
        'No change can be made yet.',
    )
    await expect(page.locator('code')).toHaveText(options)
    await page.unrouteAll({ behavior: 'ignoreErrors' })
})

test('a change being made is stopped from its page', async ({
    page,
    start,
}) => {
    const served = await start(house())
    const id = served.ids.working as string
    await page.goto(`${served.url}/#/changes/${id}`)
    await page.getByRole('button', { name: 'Stop this change' }).click()
    await expect(page.getByRole('button', { name: 'Stopping' })).toBeDisabled()
    await noSideways(page)
    served.move(id, { state: 'dismissed' })
    await expect(
        page.getByRole('button', { name: 'Bring it back' }),
    ).toBeVisible()
    await expect(page.getByRole('heading', { level: 1 })).toBeFocused()
})

test('an app is removed from its page after one question', async ({
    page,
    start,
}) => {
    const served = await start(house())
    await page.goto(`${served.url}/#/apps/tidyinvoice`)
    const remove = page.getByRole('button', { name: 'Remove this app' })
    await page.getByRole('button', { name: /^Its settings/ }).click()
    await remove.click()
    await expect(sheet(page)).toContainText('its files')
    await expect(page.getByRole('button', { name: 'Keep it' })).toBeFocused()
    await noSideways(page)
    await page.keyboard.press('Enter')
    await expect(remove).toBeVisible()
    await remove.click()
    await page.getByRole('button', { name: 'Remove it' }).click()
    await expect(page.locator('[data-app]')).toHaveCount(3)
    await expect(page.locator('[data-app=tidyinvoice]')).toHaveCount(0)
    await page.goBack()
    await expect(page.getByRole('heading', { level: 1 })).toHaveText(
        /This app does not exist/,
    )
    await expect(page.getByRole('group', { name: 'Its job' })).toHaveCount(0)
})

test('what was asked is followed under the box until it is finished', async ({
    page,
    start,
}) => {
    const served = await start(house())
    await page.goto(`${served.url}${lunchbox}`)
    await page.getByLabel('Ask for something').fill('Print the week')
    await page.getByLabel('Ask for something').press('Enter')
    const follow = page.locator('form').getByRole('link', { name: 'Follow it' })
    await expect(follow).toBeVisible()
    const { coming } = await api<Project>(served, '/api/projects/lunchbox')
    const asked = coming.find((change) => change.what === 'Print the week')
    served.move(asked?.id as string, { state: 'dismissed' })
    await page.evaluate(() =>
        document.dispatchEvent(new Event('visibilitychange')),
    )
    await expect(follow).toHaveCount(0)
})

test('every target of an app can be pressed with a thumb', async ({
    page,
    start,
    isMobile,
}) => {
    test.skip(!isMobile, 'a mouse needs less')
    const served = await start(house())
    const small = () =>
        page.locator('a, button, input, textarea, summary').evaluateAll((all) =>
            all
                .filter((one) => one.checkVisibility())
                .map((one) => {
                    const box = (
                        one.closest('label') ?? one
                    ).getBoundingClientRect()
                    return { box, name: one.textContent?.trim() }
                })
                .filter(
                    ({ box }) =>
                        Math.round(box.height) < 44
                        || Math.round(box.width) < 44,
                )
                .map(({ name, box }) => `${name} ${box.width}x${box.height}`),
        )
    for (const id of ['lunchbox', 'tidyinvoice'])
        for (const open of [
            '',
            'done',
            'next',
            'rules',
            'settings',
            'free',
            'ai',
        ]) {
            await page.goto(
                `${served.url}/#/apps/${id}${open && `?open=${open}`}`,
            )
            await page.reload()
            await expect(page.getByRole('heading').first()).toBeVisible()
            if (open) await expect(sheet(page)).toBeVisible()
            expect(await small(), `${id} ${open}`).toEqual([])
        }
    for (const path of ['', `changes/${served.ids.ready}`]) {
        await page.goto(`${served.url}/#/${path}`)
        await expect(page.getByRole('heading').first()).toBeVisible()
        expect(await small(), path).toEqual([])
    }
})

test('a long question is read in the page, with its title', async ({
    page,
    start,
}) => {
    const served = await start(house())
    await page.goto(`${served.url}/#/changes/${served.ids.question}`)
    const ask = page.locator('.decide')
    await expect(ask).toBeVisible()
    const { position, inner } = await ask.evaluate((box) => ({
        position: getComputedStyle(box).position,
        inner: box.scrollHeight - box.clientHeight,
    }))
    expect(position).toBe('static')
    expect(inner).toBeLessThanOrEqual(0)
})

test('the chosen job stands out, and a panel covers the page without moving it', async ({
    page,
    start,
}) => {
    const served = await start(house())
    await page.goto(`${served.url}${lunchbox}`)
    const job = page.getByRole('group', { name: 'Its job' })
    await expect(job).toBeVisible()
    const contrast = await job.evaluate((bar) => {
        const paint = document.createElement('canvas').getContext('2d')!
        const light = (...colors: string[]): number => {
            for (const color of colors) {
                paint.fillStyle = color
                paint.fillRect(0, 0, 1, 1)
            }
            const [r, g, b] = [...paint.getImageData(0, 0, 1, 1).data].map(
                (c) => ((c / 255 + 0.055) / 1.055) ** 2.4,
            ) as [number, number, number]
            return 0.2126 * r + 0.7152 * g + 0.0722 * b + 0.05
        }
        const around = light(
            getComputedStyle(document.documentElement).backgroundColor,
            getComputedStyle(bar).backgroundColor,
        )
        const chosen = light(
            getComputedStyle(bar.querySelector('[aria-pressed=true]')!)
                .backgroundColor,
        )
        return Math.max(around, chosen) / Math.min(around, chosen)
    })
    expect(contrast).toBeGreaterThan(1.25)
    const title = page.getByRole('heading', { level: 1 })
    const at = (await title.boundingBox())?.x
    await page.getByRole('button', { name: /^Your rules/ }).click()
    await expect(sheet(page)).toBeVisible()
    expect((await title.boundingBox())?.x).toBe(at)
    expect(
        await page.evaluate(
            () => getComputedStyle(document.documentElement).scrollbarGutter,
        ),
    ).toBe('auto')
})

test('a window at rest says so, since dim alone reads as broken', async ({
    page,
    start,
}) => {
    const served = await start(
        house({ working: [], findings: {}, running: true }),
    )
    await page.goto(served.url)
    await expect(page.locator('[data-app=lunchbox] .cap')).toHaveText(
        /^\s*Lunchbox\s+Resting\s*$/,
    )
})
