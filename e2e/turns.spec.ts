import type { Change } from '../src/api/product.ts'
import type { SeedFinding } from '../tests/seed.ts'
import {
    ago,
    allowance,
    api,
    button,
    expect,
    noSideways,
    sheet,
    strip,
    test,
    title,
    visit,
} from './support.ts'

const BUTTON = 'The button to write to us leads to a missing page'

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
    await visit(page, served)
    await expect(title(page)).toHaveText(`${BUTTON}.`)
    await expect(page.getByRole('main')).toContainText(
        'It was seen while doing something else.',
    )
    await noSideways(page)
    await button(page, 'Repair it').click()
    await expect(strip(page)).toHaveText('It will be made soon.')
    const { next } = await api<Change>(
        served,
        `/api/changes/${served.ids.seen}`,
    )
    expect(next).not.toContain('waiting for your yes')
})

test('every app says the tries of the day are used up', async ({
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
                attempts: Array.from({ length: 60 }, () => ({
                    how: 'agent' as const,
                    outcome: 'agent_failed' as const,
                    startedAt: ago(60),
                    finishedAt: ago(59),
                })),
            }),
            waits: update('club'),
        },
    })
    const words = /Today's 60 tries are used up, goes on /
    for (const id of ['shop', 'club']) {
        await visit(page, served, `apps/${id}`)
        await expect(strip(page)).toHaveText(/tries are used up/)
        await strip(page).getByRole('button').click()
        await expect(sheet(page)).toContainText(words)
        await noSideways(page)
    }
})

test('nothing says that all is well while a folder is gone', async ({
    page,
    start,
}) => {
    const served = await start({
        apps: [app('shop', 'TEST Bakery Shop')],
        allowance: allowance(20),
        meta: { 'folder_gone:shop': ago(30) },
        findings: { update: update('shop') },
    })
    await visit(page, served)
    await expect(strip(page)).toHaveText('It does not work.')
    await button(page, 'See').click()
    await expect(sheet(page)).toContainText(
        /folder of TEST Bakery Shop is no longer on this computer|Put it back/,
    )
    await expect(sheet(page)).not.toContainText('Nothing needs you')
    await noSideways(page)
})
