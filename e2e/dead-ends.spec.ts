import type { SeedFinding } from '../tests/seed.ts'
import {
    APPS,
    FINDINGS,
    type World,
    ago,
    answering,
    button,
    expect,
    house,
    noSideways,
    sheet,
    strip,
    test,
    title,
    visit,
} from './support.ts'

const BROKEN: SeedFinding = {
    app: 'lunchbox',
    watcher: 'prod',
    detector: 'prod/start',
    kind: 'does-not-start',
    severity: 'high',
    fix: 'agent',
    title: 'Repair booking',
    state: 'gave_up',
    change: { what: 'Repair booking', why: 'Nobody can book.' },
    attempts: [{ how: 'agent', outcome: 'failed_gate', finishedAt: ago(30) }],
    events: [{ ts: ago(30), action: 'gave_up' }],
}

const quiet = (more: World = {}): World =>
    house({ findings: {}, working: [], ...more })

const checked = (...apps: string[]) =>
    Object.fromEntries(
        apps.map((app) => [
            `tried:${app}`,
            JSON.stringify({ page: { at: ago(20), ok: true } }),
        ]),
    )

const rest = [
    [
        '« Not now »',
        { question: { ...FINDINGS.question, app: 'lunchbox' } },
        'Not now',
    ],
    ['a failed repair closed', { broken: BROKEN }, 'Close'],
] as const
for (const [name, findings, press] of rest)
    test(`after ${name}, the strip’s words lead to the rest`, async ({
        page,
        start,
    }) => {
        const served = await start(quiet({ findings }))
        await visit(page, served, 'apps/lunchbox')
        await button(page, press).click()
        await strip(page).getByRole('button').click()
        await expect(
            sheet(page).getByRole('heading', { level: 2 }).first(),
        ).toHaveText('Waiting for you')
        await expect(button(page, 'Settings of Lunchbox')).toBeVisible()
        await noSideways(page)
        await button(page, 'Apps').click()
        await expect(
            sheet(page).getByRole('link', { name: /^Tidy Invoice/ }),
        ).toBeVisible()
    })

test('a failed repair says who can do it, and stays said as broken', async ({
    page,
    start,
}) => {
    const served = await start(quiet({ findings: { broken: BROKEN } }))
    await visit(page, served, 'apps/lunchbox')
    await expect(title(page)).toHaveText('“Repair booking” didn’t work.')
    await expect(page.getByRole('main')).toContainText(
        'Someone who builds apps can do it: send them this note, it says what was found.',
    )
    await noSideways(page)
    await button(page, 'Close').click()
    const said = 'Still broken. It needs a person.'
    await expect(strip(page)).toHaveText(said)
    await page.reload()
    await expect(strip(page)).toHaveText(said)
})

test('a paused app leads to the others, and does not come back first', async ({
    page,
    start,
}) => {
    const served = await start(
        quiet({ findings: { question: FINDINGS.question } }),
    )
    await visit(page, served, 'apps/fern')
    await expect(strip(page)).toHaveText('Paused. Nobody is watching it.')
    await button(page, 'Paused. Nobody is watching it.').click()
    await expect(sheet(page).getByRole('heading', { level: 1 })).toHaveText(
        'Paused. Nobody is watching it.',
    )
    await expect(
        sheet(page).getByRole('link', { name: 'Club Calendar has a question' }),
    ).toBeVisible()
    await noSideways(page)
    await button(page, 'Apps').click()
    await expect(
        sheet(page).getByRole('link', { name: /^Lunchbox/ }),
    ).toBeVisible()

    await visit(page, served)
    await expect(title(page)).toContainText('Two people can book')
})

const unwell: [string, World][] = [
    ['no check was ever made', {}],
    [
        'the last check failed',
        {
            meta: {
                ...checked('tidyinvoice', 'clubcalendar'),
                'tried:lunchbox': JSON.stringify({
                    page: { at: ago(20), ok: false },
                }),
            },
        },
    ],
]
for (const [name, more] of unwell)
    test(`coming back, all is not called well when ${name}`, async ({
        page,
        start,
    }) => {
        const served = await start(
            quiet({ apps: APPS.filter((app) => !app.paused), ...more }),
        )
        await answering(page, '/api/home', { doneSince: ago(30 * 1440 + 5) })
        await visit(page, served, 'apps/lunchbox')
        await expect(sheet(page).getByRole('heading', { level: 1 })).toHaveText(
            '30 days away.',
        )
    })

test('coming back to apps that were all checked, all is well', async ({
    page,
    start,
}) => {
    const apps = APPS.filter((app) => !app.paused).map((app) => ({
        ...app,
        url: `https://${app.id}.example`,
    }))
    const served = await start(
        quiet({ apps, meta: checked(...apps.map(({ id }) => id)) }),
    )
    await answering(page, '/api/home', { doneSince: ago(30 * 1440 + 5) })
    await visit(page, served, 'apps/lunchbox')
    await expect(sheet(page).getByRole('heading', { level: 1 })).toHaveText(
        '30 days away, and all is well.',
    )
})

test('an app is said to work only once a check of its address passed', async ({
    page,
    start,
}) => {
    const served = await start(
        quiet({
            meta: checked('lunchbox', 'tidyinvoice'),
        }),
    )
    await visit(page, served, 'apps/lunchbox?open=apps')
    const row = (name: string) =>
        sheet(page).getByRole('link', { name: new RegExp(`^${name}`) })
    await expect(row('Lunchbox')).toContainText('Works')
    // Checked, but it has no address.
    await expect(row('Tidy Invoice')).toContainText('Not checked yet')
    await expect(row('Club Calendar')).toContainText('Not checked yet')
    await noSideways(page)
})

test('turned down with « No thanks », there is time to say why', async ({
    page,
    start,
}) => {
    const served = await start(quiet({ findings: { ready: FINDINGS.ready } }))
    await visit(page, served, 'apps/lunchbox')
    await button(page, 'No thanks').click()
    await expect(title(page)).toHaveText('You turned this down.')
    await page
        .getByRole('textbox', { name: 'Why not? Only if you like' })
        .fill('Too early')
    await button(page, 'For the next try').click()
    await button(page, 'Close').click()
    await expect(strip(page)).toBeVisible()
})

test('a question with no picture still says whose app it is', async ({
    page,
    start,
}) => {
    const served = await start(
        quiet({ findings: { question: FINDINGS.question } }),
    )
    await visit(page, served, 'apps/clubcalendar')
    await expect(title(page)).toContainText('Two people can book')
    await expect(
        page
            .getByRole('main')
            .getByText('Club Calendar', { exact: true })
            .and(page.locator(':not([inert] *)')),
    ).toHaveCount(1)
})

test('a page that did not open is said even when another app asks', async ({
    page,
    start,
}) => {
    const served = await start(
        quiet({
            findings: { question: FINDINGS.question },
            meta: {
                'tried:lunchbox': JSON.stringify({
                    page: { at: ago(20), ok: false },
                }),
            },
        }),
    )
    await visit(page, served, 'apps/lunchbox')
    await expect(strip(page)).toHaveText('Your first page did not open.')
    await expect(button(page, 'Apps')).toBeVisible()
})

const ANSWERING = [
    [
        'a secrets file anyone can read',
        'prod/exposed',
        'env-file',
        'lunchbox.example publishes its secrets file (.env)',
    ],
    [
        'a certificate about to run out',
        'prod/tls',
        'expiry',
        'The certificate of lunchbox.example expires in 3 days',
    ],
] as const
for (const [name, detector, kind, said] of ANSWERING)
    test(`${name} is said, and the app is not called broken`, async ({
        page,
        start,
    }) => {
        const served = await start(
            quiet({
                findings: {
                    live: {
                        app: 'lunchbox',
                        watcher: 'prod',
                        detector,
                        kind,
                        severity: 'high',
                        fix: 'agent',
                        title: said,
                        evidence: { days: 3 },
                    },
                },
            }),
        )
        await visit(page, served, 'apps/lunchbox')
        await expect(strip(page)).toHaveText('Something online is at risk.')
        await button(page, 'See').click()
        await expect(sheet(page).getByRole('heading', { level: 1 })).toHaveText(
            `${said}.`,
        )
        await expect(sheet(page)).not.toContainText('does not work')
        await noSideways(page)
    })

const HOLE: SeedFinding = {
    ...BROKEN,
    watcher: 'security',
    detector: 'security/vuln',
    kind: 'vuln',
    title: 'Close a hole in the PDF export',
    change: {
        what: 'Close a hole in the PDF export',
        why: 'Someone could read another person’s invoice.',
    },
}

test('a repair that failed on an app that works is not called broken', async ({
    page,
    start,
}) => {
    const served = await start(
        quiet({ findings: { broken: HOLE }, meta: checked('lunchbox') }),
    )
    await visit(page, served, 'apps/lunchbox')
    await button(page, 'Close').click()
    const said = 'A repair didn’t work. It needs a person.'
    await expect(strip(page)).toHaveText(said)
    await noSideways(page)
    await page.reload()
    await expect(strip(page)).toHaveText(said)
})

test('an update put off is said to wait', async ({ page, start }) => {
    const update: SeedFinding = {
        ...FINDINGS.ready,
        watcher: 'deps',
        detector: 'deps/outdated',
        kind: 'outdated',
        fix: 'deterministic',
        title: 'Update the ready-made parts',
        change: {
            what: 'Update the ready-made parts',
            why: 'Newer versions are out.',
        },
    }
    const served = await start(quiet({ findings: { update } }))
    await visit(page, served, 'apps/lunchbox')
    await button(page, 'Not now').click()
    await expect(strip(page)).toHaveText('An update waits for you.')
    await noSideways(page)
})

test('coming back, the other app whose check failed is named', async ({
    page,
    start,
}) => {
    const apps = APPS.filter((app) => !app.paused).map((app) => ({
        ...app,
        url: `https://${app.id}.example`,
    }))
    const served = await start(
        quiet({
            apps,
            meta: {
                ...checked('lunchbox', 'clubcalendar'),
                'tried:tidyinvoice': JSON.stringify({
                    page: { at: ago(20), ok: false },
                }),
            },
        }),
    )
    await answering(page, '/api/home', { doneSince: ago(30 * 1440 + 5) })
    await visit(page, served, 'apps/lunchbox')
    await expect(sheet(page).getByRole('heading', { level: 1 })).toHaveText(
        '30 days away.',
    )
    await noSideways(page)
    await sheet(page)
        .getByRole('link', { name: 'Tidy Invoice Its last check failed' })
        .click()
    await expect(page).toHaveURL(/apps\/tidyinvoice/)
})

test('the app one is on, pressed among the apps, is gone back to', async ({
    page,
    start,
}) => {
    const served = await start(quiet())
    await visit(page, served, 'apps/lunchbox?open=apps')
    await sheet(page)
        .getByRole('link', { name: /^Lunchbox/ })
        .click()
    await expect(sheet(page)).toHaveCount(0)
    await expect(page).toHaveURL(/apps\/lunchbox$/)

    await visit(page, served, 'apps/lunchbox?open=apps')
    await button(page, 'History and settings').click()
    await expect(button(page, 'Settings of Lunchbox')).toBeVisible()
    await noSideways(page)
})

test('a missing secret is said once, and names no page that is not there', async ({
    page,
    start,
}) => {
    const served = await start(
        quiet({
            meta: {
                'start:lunchbox': JSON.stringify({
                    at: ago(5),
                    key: 'seed',
                    trouble: { why: null, setting: 'BOOKING_API_KEY' },
                }),
            },
        }),
    )
    await visit(page, served, 'apps/lunchbox?open=done')
    await expect(button(page, 'Give it BOOKING_API_KEY')).toBeVisible()
    await expect(sheet(page)).not.toContainText('app’s page')
    await expect(sheet(page)).not.toContainText("app's page")
    await expect(sheet(page)).not.toContainText('cannot start until')
    await noSideways(page)
})
