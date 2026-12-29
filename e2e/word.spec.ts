import { existsSync } from 'node:fs'
import { join } from 'node:path'
import type { Change, Project } from '../src/api/product.ts'
import { makeRepo } from '../tests/kit.ts'
import {
    APPS,
    FINDINGS,
    type World,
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

const asked = (line: string, more: object) => ({
    ...FINDINGS.working,
    says: undefined,
    app: 'clubcalendar',
    title: line,
    state: 'open' as const,
    ...more,
    change: { asked: line, what: line, why: 'You asked for it.' },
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

test('an app shows everything that waits, what is finished first', async ({
    page,
    start,
}) => {
    const served = await start(waiting())
    await visit(page, served, 'apps/clubcalendar')
    await expect(title(page)).toHaveText('Show the evening price.')
    await button(page, '3 things wait for you').click()
    await expect(sheet(page).getByRole('link')).toContainText([
        /Show the evening price.*Ready for your yes/s,
        /Two people can book.*Has a question for you/s,
        /Send a reminder.*It did not work/s,
    ])
    await noSideways(page)
    for (const [name, says] of [
        [/Two people can book/, /Two people can book/],
        [/Send a reminder/, /“Send a reminder” didn’t work/],
    ] as const) {
        await visit(page, served, 'apps/clubcalendar?open=waiting')
        await sheet(page).getByRole('link', { name }).click()
        await expect(title(page)).toHaveText(says)
        await button(page, /^(Not now|Close)$/).click()
        await expect(page).toHaveURL(/#\/apps\/clubcalendar$/)
    }
})

test('what is put off lets the next question come', async ({ page, start }) => {
    const served = await start(waiting())
    await visit(page, served, 'apps/clubcalendar')
    await button(page, 'No thanks').click()
    await button(page, 'Close').click()
    await expect(title(page)).toContainText('Two people can book')
    await button(page, 'Not now').click()
    await expect(title(page)).toHaveText('“Send a reminder” didn’t work.')
    await button(page, 'Close').click()
    await expect(strip(page)).toHaveText('2 things wait for you.')
    await button(page, 'See').click()
    await expect(sheet(page).getByRole('link')).toHaveCount(2)
})

test('what was seen broken asks, and an idea never does', async ({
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
    await visit(page, served, 'apps/lunchbox')
    await expect(title(page)).toHaveText('Lunchbox')
    await visit(page, served, 'apps/clubcalendar')
    await expect(title(page)).toHaveText('Cancel removes the wrong booking.')
    await expect(page.getByRole('main')).toContainText(
        'It was seen while doing something else.',
    )
    await expect(button(page, 'Repair it')).toBeVisible()
})

test('an app without checks says that only its page is looked at, and offers to add some', async ({
    page,
    start,
}) => {
    const served = await start(
        house({ working: [], meta: { 'own-checks:clubcalendar': 'no' } }),
    )
    await visit(page, served, 'apps/clubcalendar?open=settings')
    await expect(sheet(page)).not.toContainText('has no checks of its own')
    await page.getByRole('radio', { name: /^Repairs/ }).check()
    await expect(sheet(page)).toContainText(
        'has no checks of its own, so its changes still wait for your yes.',
    )
    await page.getByRole('radio', { name: /^Everything/ }).check()
    await expect(sheet(page)).toContainText(
        'has no checks of its own: a change goes online once its page opens, neither empty nor in error, and no text is seen to become unreadable on a computer’s screen. Its looks are not judged beyond that.',
    )
    await noSideways(page)
    await button(page, 'Add checks first').click()
    await page
        .getByRole('link', { name: 'Follow the checks being added' })
        .click()
    await expect(title(page)).toContainText('Add checks')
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
    await visit(page, served, `changes/${served.ids.update}`)
    await button(page, 'What is this?').click()
    await expect(
        page.getByText(`Your rule “${rule}” kept marked out of it.`),
    ).toHaveCount(1)
    await noSideways(page)
    await visit(page, served, `apps/${app!.id}?open=rules`)
    await expect(sheet(page)).toContainText(/Holds back marked [\d.]+\./)
})

test('no to a change can say why, for the next try or always', async ({
    page,
    start,
}) => {
    const served = await start(house({ working: [] }))
    const id = served.ids.idea
    await visit(page, served, `changes/${id}`)
    await button(page, 'No thanks').click()
    await expect(title(page)).toHaveText('You turned this down.')
    const why = page.getByLabel('Why not? Only if you like')
    await why.fill('Too much for one page')
    await button(page, 'For the next try').click()
    await expect(why).toHaveValue('')
    await expect(page.getByRole('main')).toContainText(
        '“Too much for one page” is kept for the next try.',
    )
    await why.fill('Never add accounts')
    await button(page, 'Always').click()
    await expect(page.getByRole('main')).toContainText(
        '“Never add accounts” is now a rule of Lunchbox, kept by every change.',
    )
    await noSideways(page)
    const { rules } = await api<Project>(served, '/api/projects/lunchbox')
    expect(rules).toContain('Never add accounts')
    await button(page, 'What is this?').click()
    await expect(page.getByRole('main')).toContainText(
        'You said: “Too much for one page”.',
    )
    await button(page, 'Bring it back').click()
    await expect(strip(page)).toBeVisible()
    await expect
        .poll(
            async () => (await api<Change>(served, `/api/changes/${id}`)).state,
        )
        .toBe('planned')
})

test('an update is never asked about again once told so', async ({
    page,
    start,
}) => {
    const { ready } = FINDINGS
    const served = await start(
        house({
            working: [],
            findings: {
                update: {
                    ...ready,
                    watcher: 'deps',
                    detector: 'deps/outdated',
                    kind: 'outdated',
                    fix: 'deterministic',
                },
            },
        }),
    )
    await visit(page, served, 'apps/lunchbox')
    await expect(button(page, 'Not now')).toBeVisible()
    await button(page, 'What is this?').click()
    await button(page, 'Don’t ask me this again').click()
    await expect(strip(page)).toBeVisible()
    expect(
        (await api<Change>(served, `/api/changes/${served.ids.update}`)).state,
    ).toBe('refused')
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
                findings: {},
                apps: APPS.map((app) =>
                    app.id === 'clubcalendar' ?
                        { ...app, path: repo.path }
                    :   app,
                ),
            }),
        )
        await visit(page, served, 'apps/clubcalendar')
        await expect(strip(page)).toHaveText(
            'Your folder is behind what is online.',
        )
        await button(page, 'See').click()
        await expect(sheet(page)).toContainText('adding them could lose work')
        await expect(sheet(page)).toContainText(
            'Bring the branch maintain/saved',
        )
        await expect(button(page, 'Bring them there')).toHaveCount(0)
        await expect(button(page, 'Copy')).toBeVisible()
        await noSideways(page)

        repo.git('checkout', '-q', '--', 'index.html')
        await page.reload()
        await button(page, 'Bring them there').click()
        await expect(sheet(page)).toContainText(
            'Your folder has the latest changes.',
        )
        expect(existsSync(join(repo.path, 'hours.html'))).toBe(true)
    } finally {
        repo.cleanup()
    }
})
