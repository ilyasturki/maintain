import type { Page } from '@playwright/test'
import type { Change } from '../src/api/product.ts'
import type { SeedFinding } from '../tests/seed.ts'
import { ago, allowance, api, expect, noSideways, test } from './support.ts'

const BUTTON = 'The button to write to us leads to a missing page'
const head = (page: Page) => page.getByRole('heading', { level: 1 })
const sheet = (page: Page) => page.getByRole('dialog')

const app = (id: string, name: string) => ({
    id,
    name,
    focus: 'maintain' as const,
    freedom: 'small' as const,
    startedAt: ago(9000),
})
const update = (id: string, extra: Partial<SeedFinding> = {}): SeedFinding => ({
    app: id,
    watcher: 'deps',
    fix: 'agent',
    title: 'Update the calendar',
    change: { what: 'Update the calendar', why: 'A newer version is out.' },
    ...extra,
})

test('what was seen broken on the way is repaired on a yes', async ({
    page,
    start,
}) => {
    const served = await start({
        apps: [app('shop', 'TEST Bakery Shop')],
        allowance: allowance(20),
        findings: {
            update: update('shop'),
            seen: {
                app: 'shop',
                watcher: 'review',
                detector: 'review/noticed',
                kind: 'noticed',
                fix: 'agent',
                title: BUTTON,
                change: {
                    what: BUTTON,
                    why: 'Seen while doing “Update the calendar”.',
                },
            },
        },
    })
    await page.goto(served.url)
    await expect(head(page)).toContainText('One thing needs you.')
    await expect(page.getByRole('region', { name: 'Needs you' })).toContainText(
        'Seen on the way, waiting for your yes.',
    )
    await page.goto(`${served.url}/#/apps/shop`)
    await page.getByRole('button', { name: /^Coming up/ }).click()
    await expect(sheet(page)).toContainText('Seen while doing')
    await expect(sheet(page)).toContainText(BUTTON)
    await noSideways(page)
    await sheet(page).getByRole('button', { name: 'Repair it' }).click()
    await expect
        .poll(
            async () =>
                (await api<Change>(served, `/api/changes/${served.ids.seen}`))
                    .next,
        )
        .not.toContain('waiting for your yes')
    await expect(sheet(page).getByText('Seen while doing')).toHaveCount(0)
})

test('home and the app say the tries of the day are used up', async ({
    page,
    start,
}) => {
    const served = await start({
        apps: [app('shop', 'TEST Bakery Shop'), app('club', 'TEST Club Site')],
        allowance: allowance(20),
        findings: {
            tried: update('shop', {
                subject: 'tried',
                state: 'dismissed',
                attempts: Array.from({ length: 20 }, () => ({
                    how: 'agent' as const,
                    outcome: 'agent_failed' as const,
                    startedAt: ago(60),
                    finishedAt: ago(59),
                })),
            }),
            waits: update('club'),
        },
    })
    const words = /Today's 20 tries are used up, goes on /
    await page.goto(served.url)
    await expect(page.locator('.say')).toContainText(words)
    await noSideways(page)
    await page.goto(`${served.url}/#/apps/club`)
    await expect(page.locator('.now')).toContainText(words)
})

test('home does not say nothing needs you while a folder is gone', async ({
    page,
    start,
}) => {
    const served = await start({
        apps: [app('shop', 'TEST Bakery Shop')],
        allowance: allowance(20),
        meta: { 'folder_gone:shop': ago(30) },
        findings: { update: update('shop') },
    })
    await page.goto(served.url)
    await expect(page.locator('.say')).toContainText(
        'The folder of TEST Bakery Shop is no longer on this computer.',
    )
    await expect(head(page)).not.toContainText('Nothing needs you')
    await page.goto(`${served.url}/#/apps/shop`)
    await expect(page.locator('.now')).toContainText('Put it back')
    await noSideways(page)
})
