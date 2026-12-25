import { existsSync } from 'node:fs'
import { join } from 'node:path'
import type { Page } from '@playwright/test'
import type { Project } from '../src/api/product.ts'
import { makeRepo } from '../tests/kit.ts'
import {
    APPS,
    FINDINGS,
    type World,
    ago,
    api,
    expect,
    house,
    noSideways,
    passed,
    test,
} from './support.ts'

const asked = (title: string, more: object) => ({
    ...FINDINGS.working,
    says: undefined,
    app: 'clubcalendar',
    title,
    state: 'open' as const,
    ...more,
    change: { asked: title, what: title, why: 'You asked for it.' },
})

const waiting = (): World => {
    const { question } = FINDINGS
    return house({
        working: [],
        findings: {
            question,
            broke: {
                ...asked('Send a reminder', { state: 'gave_up' }),
                attempts: [{ how: 'agent', outcome: 'failed_gate' }],
            },
            done: {
                ...asked('Show the evening price', {
                    state: 'proposed',
                    branch: 'b',
                }),
                attempts: [
                    { how: 'agent', outcome: 'proposed', proofs: passed(4) },
                ],
            },
        },
    })
}

const note = (page: Page) => page.getByRole('region', { name: 'Needs you' })

test('an app shows everything that waits, what is finished first', async ({
    page,
    start,
}) => {
    const served = await start(waiting())
    await page.goto(`${served.url}/#/apps/clubcalendar`)
    await expect(note(page)).toContainText('3 things need you')
    await expect(note(page).locator('.box')).toContainText(
        'Show the evening price. Ready for your yes.',
    )
    await expect(note(page).getByRole('listitem')).toContainText([
        /Stop two people.*Has a question for you/,
        /Send a reminder.*It did not work/,
    ])
    await noSideways(page)
    for (const [name, key] of [
        [/Stop two people/, 'question'],
        [/Send a reminder/, 'broke'],
        ['Look and decide', 'done'],
    ] as const) {
        await note(page).getByRole('link', { name }).click()
        await expect(page).toHaveURL(new RegExp(served.ids[key] as string))
        await page.goBack()
    }
})

test('a long list of what waits is whole behind one tap', async ({
    page,
    start,
}) => {
    const served = await start(
        house({
            findings: Object.fromEntries(
                Array.from({ length: 9 }, (_, i) => [
                    `n${i}`,
                    {
                        ...asked(`Wish ${i}`, {
                            state: 'proposed',
                            branch: 'b',
                        }),
                        events: [{ ts: ago(60 - i), action: 'proposed' }],
                    },
                ]),
            ),
        }),
    )
    await page.goto(`${served.url}/#/apps/clubcalendar`)
    await expect(note(page).getByRole('listitem')).toHaveCount(3)
    await note(page).getByRole('button', { name: 'See all 9' }).click()
    await expect(page.getByRole('dialog').getByRole('listitem')).toHaveCount(9)
})

test('a frame is orange only beside an orange button, and a suggestion is counted apart', async ({
    page,
    start,
}) => {
    const seen = {
        app: 'clubcalendar',
        watcher: 'review' as const,
        detector: 'review/noticed',
        kind: 'noticed',
        title: 'Cancel removes the wrong booking',
        detail: '',
        fix: 'agent' as const,
    }
    const served = await start(
        house({
            working: [],
            apps: APPS.map((app) => ({ ...app, focus: 'build' as const })),
            findings: { idea: FINDINGS.idea, seen },
        }),
    )
    await page.goto(served.url)
    await expect(page.locator('[data-app=lunchbox]')).toContainText(
        '1 suggestion',
    )
    for (const [path, orange] of [
        ['', 1],
        ['#/apps/lunchbox', 0],
        ['#/apps/clubcalendar', 1],
    ] as const) {
        await page.goto('about:blank')
        await page.goto(`${served.url}/${path}`)
        await expect(page.getByRole('heading', { level: 1 })).toBeVisible()
        await expect(page.locator('.btn.call')).toHaveCount(orange)
        await expect(page.locator('.glass.calls')).toHaveCount(orange)
    }
    await expect(note(page)).toContainText(
        'Seen while doing something else, so it waits for your yes.',
    )
    await expect(
        note(page).getByRole('button', { name: 'Repair it' }),
    ).toBeVisible()
})

test('the picture is shaded at home only, and never where one decides', async ({
    page,
    start,
}) => {
    const served = await start(house({ working: [] }))
    const veil = page.locator('.veil').first()
    const paths = [
        ['', '1'],
        ['#/apps/clubcalendar', '0'],
        [`#/changes/${served.ids.question}`, '0'],
    ] as const
    for (const [path, shade] of paths) {
        await page.goto('about:blank')
        await page.goto(`${served.url}/${path}`)
        await expect(veil).toHaveCSS('opacity', shade)
    }
})

test('an app without checks says that only its page is looked at, and offers to add some', async ({
    page,
    start,
}) => {
    const served = await start(
        house({ working: [], meta: { 'own-checks:clubcalendar': 'no' } }),
    )
    await page.goto(`${served.url}/#/apps/clubcalendar`)
    await page.getByRole('button', { name: /^Before going online/ }).click()
    const sheet = page.getByRole('dialog')
    await sheet.getByRole('radio', { name: /^Ask me first/ }).check()
    await expect(sheet).not.toContainText('has no checks of its own')
    await sheet.getByRole('radio', { name: /^Small things alone/ }).check()
    await expect(sheet).toContainText(
        'has no checks of its own, so its changes still wait for your yes.',
    )
    await sheet.getByRole('radio', { name: /^Everything alone/ }).check()
    await expect(sheet).toContainText(
        'has no checks of its own: a change goes online once its page opens, neither empty nor in error, and no text is seen to become unreadable on a computer’s screen. Its looks are not judged beyond that.',
    )
    await noSideways(page)
    await sheet.getByRole('button', { name: 'Add checks first' }).click()
    await sheet
        .getByRole('link', { name: 'Follow the checks being added' })
        .click()
    await expect(page.getByRole('heading', { level: 1 })).toContainText(
        'Add checks',
    )
})

test('names in a row line up, and what waits leaves most of a phone to the apps', async ({
    page,
    start,
}) => {
    const served = await start(house())
    await page.goto(served.url)
    await expect(page.locator('[data-app]').first()).toBeVisible()
    const tops = await page.locator('[data-app] .cap b').evaluateAll((names) =>
        names.map((name) => {
            const { top, left } = name.getBoundingClientRect()
            return { top: Math.round(top), left: Math.round(left) }
        }),
    )
    const [first] = tops
    expect(tops.filter(({ top }) => top === first?.top).length).toBeGreaterThan(
        1,
    )
    const { width, height } = page.viewportSize()!
    if (width < 1000) {
        const dock = await page.locator('.dock').boundingBox()
        expect(dock!.height).toBeLessThan(height / 4)
    }
})

test('a rule says what it keeps, on the change and in the rules', async ({
    page,
    start,
}) => {
    const rule = 'Never touch marked'
    const [app] = APPS
    const served = await start(
        house({
            working: [],
            apps: [{ ...app!, rules: [rule] }],
            findings: {
                update: {
                    ...FINDINGS.ready,
                    app: app!.id,
                    watcher: 'deps',
                    detector: 'deps/outdated',
                    kind: 'outdated',
                    fix: 'deterministic',
                    evidence: {
                        class: 'patch',
                        packages: ['express', 'marked'].map((name) => ({
                            name,
                            current: '1.0.0',
                            target: '1.0.1',
                            coveredBy: null,
                        })),
                    },
                    attempts: [
                        {
                            how: 'recipe',
                            outcome: 'proposed',
                            proofs: [
                                ...passed(4),
                                {
                                    name: 'kept-by-rule',
                                    ok: true,
                                    level: 'not-run',
                                    detail: `marked kept as it is by the owner's rule "${rule}"`,
                                    durationMs: 0,
                                },
                            ],
                        },
                    ],
                },
            },
        }),
    )
    await page.goto(`${served.url}/#/changes/${served.ids.update}`)
    await expect(
        page.getByText(`Your rule “${rule}” kept marked out of it.`),
    ).toHaveCount(1)
    await noSideways(page)
    await page.goto(`${served.url}/#/apps/${app!.id}?open=rules`)
    await expect(page.getByRole('dialog')).toContainText(
        /Holds back marked [\d.]+\./,
    )
})

test('no to a change can say why, for the next try or always', async ({
    page,
    start,
}) => {
    const served = await start(house())
    await page.goto(`${served.url}/#/changes/${served.ids.idea}`)
    await page.getByRole('button', { name: 'No', exact: true }).click()
    const why = page.getByLabel('Why not? Only if you like')
    await why.fill('Too much for one page')
    await why.press('Enter')
    await expect(page.locator('main')).toContainText(
        'You said: “Too much for one page”. If you bring it back, the next try is guided by it, then waits for your yes.',
    )
    await why.fill('Never add accounts')
    await page.getByRole('button', { name: 'Always', exact: true }).click()
    await expect(page.locator('main')).toContainText(
        '“Never add accounts” is now a rule of Lunchbox, kept by every change.',
    )
    await noSideways(page)
    const { rules } = await api<Project>(served, '/api/projects/lunchbox')
    expect(rules).toContain('Never add accounts')
    await page.getByRole('button', { name: 'Bring it back' }).click()
    await expect(page.locator('main')).toContainText('It was guided by it.')
    await expect(why).toHaveCount(0)
})

test('on a phone, the buttons that send why are never under the bar', async ({
    page,
    start,
}) => {
    await page.setViewportSize({ width: 390, height: 500 })
    const served = await start(house())
    await page.goto(`${served.url}/#/changes/${served.ids.ready}`)
    await page.getByRole('button', { name: 'Not this', exact: true }).click()
    const always = page.getByRole('button', { name: 'Always', exact: true })
    const bar = page.getByRole('link', { name: 'All apps' }).last()
    await expect(always).toBeVisible()
    await expect(bar).toBeVisible()
    for (let top = 0; top <= 900; top += 60) {
        await page.evaluate((y) => window.scrollTo(0, y), top)
        const [button, below] = [
            (await always.boundingBox())!,
            (await bar.boundingBox())!,
        ]
        expect(button.y + button.height).toBeLessThanOrEqual(below.y)
    }
})

test('what is online comes to the folder in one press, or the page says why not', async ({
    page,
    start,
}) => {
    const repo = makeRepo({ files: { 'index.html': 'old\n' } })
    try {
        repo.git('checkout', '-q', '-b', 'maintain/saved')
        repo.commit('feat: hours', { 'hours.html': 'new\n' })
        repo.git('checkout', '-q', 'main')
        repo.write('index.html', 'half written\n')
        const served = await start(
            house({
                working: [],
                apps: APPS.map((app) =>
                    app.id === 'clubcalendar' ?
                        { ...app, path: repo.path }
                    :   app,
                ),
            }),
        )
        await page.goto(`${served.url}/#/apps/clubcalendar`)
        const folder = page.getByRole('region', { name: 'Your folder' })
        await expect(folder).toContainText('adding them could lose work')
        await expect(folder).toContainText('Bring the branch maintain/saved')
        await expect(folder.getByRole('button')).toHaveText(['Copy'])
        await noSideways(page)

        repo.git('checkout', '-q', '--', 'index.html')
        await page.reload()
        await folder.getByRole('button', { name: 'Bring them there' }).click()
        await expect(folder).toHaveText('Your folder has the latest changes.')
        expect(existsSync(join(repo.path, 'hours.html'))).toBe(true)
        await page.reload()
        await expect(folder).toHaveCount(0)
    } finally {
        repo.cleanup()
    }
})
