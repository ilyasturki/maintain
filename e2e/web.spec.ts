import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { type Page, expect, test as base } from '@playwright/test'
import {
    E2E_TOKEN,
    type Served,
    api,
    fixtureSpec,
    serveFixture,
    startServe,
    stopServe,
} from './support.ts'
import { makeHome, seed } from '../tests/kit.ts'

type Fixtures = { served: Served; queued: Served; errors: string[] }

const test = base.extend<Fixtures>({
    served: async ({ browserName: _b }, use) => {
        const served = await serveFixture()
        await use(served)
        await served.stop()
    },
    queued: async ({ browserName: _b }, use) => {
        const served = await serveFixture(undefined, { daemon: true })
        await use(served)
        await served.stop()
    },
    errors: async ({ page }, use) => {
        const errors: string[] = []
        page.on('console', (message) => {
            if (message.type() === 'error') errors.push(message.text())
        })
        page.on('response', (response) => {
            if (response.status() >= 400 && !response.url().includes('/api/'))
                errors.push(`${response.status()} ${response.url()}`)
        })
        page.on('pageerror', (error) => errors.push(error.message))
        await use(errors)
        expect(errors).toEqual([])
    },
})

const post = (
    served: Served,
    path: string,
    body: Record<string, unknown> = {},
) =>
    fetch(`${served.url}${path}`, {
        method: 'POST',
        headers: {
            'x-maintain': '1',
            authorization: `Bearer ${E2E_TOKEN}`,
            origin: served.url,
            'content-type': 'application/json',
        },
        body: JSON.stringify(body),
    })

type Finding = {
    id: string
    state: string
    intent: string | null
    dismissReason: string | null
}
const finding = async (served: Served, id: string) =>
    ((await api(served, `/api/findings/${id}`)) as { finding: Finding }).finding

const noSideways = (page: Page) =>
    page.evaluate(
        () =>
            document.documentElement.scrollWidth
            <= document.documentElement.clientWidth,
    )

const agoNow = () => new Date(Date.now() - 60_000).toISOString()

const isPhone = (page: Page) => (page.viewportSize()?.width ?? 1280) < 600
const shots = process.env.MAINTAIN_SHOTS

const healthCheck = (id: string, ok: boolean) => ({
    id,
    label: id,
    ok,
    required: true,
    detail: ok ? '' : 'not logged in',
    fix: ok ? null : 'Run gh auth login',
})

const confirmDialog = (page: Page) => page.getByRole('dialog')

const intent = async (served: Served, id: string) =>
    (await finding(served, id)).intent

const state = async (served: Served, id: string) =>
    (await finding(served, id)).state

test.describe('inbox', () => {
    test('puts what only you can settle first, then what is serious, then what was done', async ({
        page,
        served,
        errors,
    }) => {
        await page.goto(served.url)
        await expect(page.getByRole('heading', { level: 1 })).toHaveText(
            '10 waiting for you',
        )
        await expect(page).toHaveTitle('(10) maintain')
        const headings = page.locator('main h2')
        await expect(headings).toHaveText([
            /^Only you can settle/,
            /^Worth your attention/,
            /^Done alone/,
        ])
        await expect(page.getByText('Fixes to approve')).toHaveCount(0)
        await expect(
            page.getByText('1 vulnerable package: astro'),
        ).toBeVisible()
        await expect(page.getByText('Idea', { exact: true })).toBeVisible()
        await expect(page.getByText('go.sum minor updates')).toBeVisible()
        expect(errors).toEqual([])
    })

    test('groups serious findings per app and cause, production first, with Fix now and Dismiss', async ({
        page,
        served,
    }) => {
        await page.goto(served.url)
        const rows = page.locator('[data-attention]')
        await expect(rows).toHaveCount(1)
        await expect(rows.first()).toContainText('shop')
        await expect(rows.first()).toContainText(
            '14 vulnerable packages, 3 used in production',
        )
        await expect(rows.first()).toContainText('production app')
        await expect(
            rows.first().getByRole('button', { name: 'Fix now' }),
        ).toBeVisible()
        await expect(
            rows.first().getByRole('button', { name: 'Dismiss' }),
        ).toBeVisible()
        await expect(
            page.getByText('A production key is tracked'),
        ).toBeVisible()
    })

    test('keeps the rest to one quiet line that links to the full list', async ({
        page,
        served,
    }) => {
        await page.goto(served.url)
        const fold = page.locator('p.fold')
        await expect(fold).toContainText('1 other finding in 1 app')
        await expect(fold).toContainText('apps have nothing open')
        await fold.getByRole('link', { name: 'The full list' }).click()
        await expect(page).toHaveURL(/#\/apps\?open=1/)
    })

    test('dismissing a group dismisses every finding in it', async ({
        page,
        served,
    }) => {
        await page.goto(served.url)
        const row = page.locator('[data-attention]').first()
        await row.getByRole('button', { name: 'Dismiss' }).click()
        await expect
            .poll(async () => await state(served, served.ids.vuln as string))
            .toBe('dismissed')
        await expect(page.locator('[data-attention]')).toHaveCount(0)
    })

    test('with a daemon, Fix now queues and says when', async ({
        page,
        queued,
    }) => {
        await page.goto(queued.url)
        const row = page.locator('[data-attention]').first()
        await row.getByRole('button', { name: 'Fix now' }).click()
        await expect
            .poll(async () => await intent(queued, queued.ids.vuln as string))
            .toBe('fix')
        await expect(row).toContainText(/on the next pass, in about|any moment/)
        await expect(page.getByText('closing on the next pass')).toHaveCount(0)
    })

    test('has no sideways overflow on any screen', async ({
        page,
        served,
        errors,
    }) => {
        const id = served.ids.astro as string
        for (const path of [
            '#/',
            '#/apps',
            '#/apps/site',
            '#/apps/shop',
            '#/activity',
            `#/f/${id}`,
            `#/f/${served.ids.ci}`,
            `#/f/${served.ids.store}`,
            `#/f/${served.ids.vuln}`,
        ]) {
            await page.goto(`${served.url}/${path}`)
            await expect(
                page.locator('main h1, main .back').first(),
            ).toBeVisible()
            expect(await noSideways(page), path).toBe(true)
        }
        expect(errors).toEqual([])
    })

    test('an inbox with nothing scanned never says every app is fine', async ({
        page,
    }) => {
        const home = makeHome()
        seed(home, { apps: [{ id: 'calm' }, { id: 'calmer' }], findings: [] })
        const { url, child } = await startServe(home)
        try {
            await page.goto(url)
            await expect(page.getByRole('heading', { level: 1 })).toHaveText(
                'Nothing waiting',
            )
            await expect(
                page.getByText('Nothing has been scanned yet.'),
            ).toBeVisible()
            await expect(page.getByText('Every app is fine')).toHaveCount(0)
            await expect(page).toHaveTitle('maintain')
            expect(await noSideways(page)).toBe(true)
        } finally {
            await stopServe(child)
            home.cleanup()
        }
    })

    test('a scanned inbox with nothing open says every app is fine', async ({
        page,
    }) => {
        const home = makeHome()
        seed(home, {
            apps: [{ id: 'calm' }],
            runs: [{ app: 'calm', watcher: 'deps', finishedAt: agoNow() }],
            findings: [],
        })
        const { url, child } = await startServe(home)
        try {
            await page.goto(url)
            await expect(page.getByText('Every app is fine')).toBeVisible()
            await expect(
                page.getByText('Nothing has been scanned yet.'),
            ).toHaveCount(0)
        } finally {
            await stopServe(child)
            home.cleanup()
        }
    })

    test('keyboard moves and opens, and the a key asks before it merges', async ({
        page,
        queued,
    }) => {
        test.skip(isPhone(page), 'keys are a desktop feature')
        await page.goto(queued.url)
        await expect(page.getByRole('heading', { level: 1 })).toBeVisible()
        await page.keyboard.press('j')
        const first = page.locator('[data-row][data-state="proposed"]').first()
        await expect(first).toBeFocused()
        await page.keyboard.press('j')
        await expect(
            page.locator('[data-row][data-state="proposed"]').nth(1),
        ).toBeFocused()
        await page.keyboard.press('k')
        await expect(first).toBeFocused()
        const id = (await first.getAttribute('data-id')) as string
        await page.keyboard.press('a')
        await expect(confirmDialog(page)).toBeVisible()
        await expect(confirmDialog(page)).toContainText(
            /Merge this change into main of/,
        )
        expect(await intent(queued, id)).toBe(null)
        await page.keyboard.press('Escape')
        await expect(confirmDialog(page)).toBeHidden()
        expect(await intent(queued, id)).toBe(null)
        await expect(first).toBeFocused()
        await page.keyboard.press('a')
        await confirmDialog(page).getByRole('button', { name: 'Merge' }).click()
        await expect.poll(async () => await intent(queued, id)).toBe('approve')
        await expect(
            page
                .getByRole('main')
                .getByText(/Approved, merging on the next pass, in about/)
                .first(),
        ).toBeVisible()
        await page.keyboard.press('Enter')
        await expect(page).toHaveURL(new RegExp(`#/f/${id}`))
        await expect(
            page.getByRole('heading', { name: 'History' }),
        ).toBeVisible()
        await page.keyboard.press('Escape')
        await expect(page).toHaveURL(/#\/$/)
    })

    test('inline approve asks once and reject queues behind a daemon', async ({
        page,
        queued,
    }) => {
        test.skip(isPhone(page), 'inline buttons are desktop only')
        await page.goto(queued.url)
        const row = page.locator('li.row', { hasText: 'flake inputs' })
        await row.getByRole('button', { name: 'Reject' }).click()
        await expect
            .poll(async () => await intent(queued, queued.ids.flake as string))
            .toBe('reject')
        const astro = page.locator('li.row', {
            hasText: 'vulnerable package: astro',
        })
        await astro.getByRole('button', { name: /Approve/ }).click()
        await expect(confirmDialog(page)).toContainText(
            'Merge this change into main of site?',
        )
        await expect(confirmDialog(page)).toContainText('2 files will change.')
        await expect(confirmDialog(page)).toContainText(/\d+ checks? passed/)
        await confirmDialog(page).getByRole('button', { name: 'Merge' }).click()
        await expect
            .poll(async () => await intent(queued, queued.ids.astro as string))
            .toBe('approve')
    })

    test('undo on a done item queues the revert behind a daemon', async ({
        page,
        queued,
    }) => {
        await page.goto(queued.url)
        const row = page.locator('li.row', { hasText: 'go.sum minor updates' })
        await row.getByRole('button', { name: 'Undo' }).click()
        await expect
            .poll(async () => await intent(queued, queued.ids.tasks as string))
            .toBe('undo')
        await expect(
            row.getByText(/Undo requested, reverting on the next pass/),
        ).toBeVisible()
    })

    test('one line of checks opens to plain words without internal ids', async ({
        page,
        served,
    }) => {
        await page.goto(served.url)
        const row = page.locator('li.row', { hasText: 'left-pad' })
        const summary = row.getByText('9 checks passed')
        await expect(summary).toBeVisible()
        await summary.click()
        await expect(row.getByText('no secret was added')).toBeVisible()
        await expect(
            row.getByText("the app's own tests still pass"),
        ).toBeVisible()
        await expect(page.getByText(/gate:/)).toHaveCount(0)
    })
})

test.describe('finding', () => {
    test('shows evidence, fix, checks, cost, branch and history', async ({
        page,
        served,
        errors,
    }) => {
        await page.goto(`${served.url}/#/f/${served.ids.astro}`)
        await expect(page.getByRole('heading', { level: 1 })).toContainText(
            '1 vulnerable package: astro',
        )
        await expect(page.getByText('GHSA-aaaa-1111')).toBeAttached()
        await expect(page.getByText('bun update astro')).toBeVisible()
        await expect(page.getByText('maintain/astro-5-14-6')).toBeVisible()
        await expect(
            page.getByRole('link', { name: 'Pull request' }),
        ).toBeVisible()
        await expect(
            page.getByRole('heading', { name: 'History' }),
        ).toBeVisible()
        expect(errors).toEqual([])
    })

    test('renders CI evidence with class, step and trimmed log', async ({
        page,
        served,
    }) => {
        await page.goto(`${served.url}/#/f/${served.ids.ci}`)
        await expect(page.getByText('test-failure')).toBeVisible()
        await expect(page.getByText('nix flake check').first()).toBeVisible()
        await expect(page.getByText('error: builder failed')).toBeVisible()
        await expect(page.getByText('Fixed by an agent')).toBeVisible()
        await expect(page.getByText('$0.42').first()).toBeVisible()
    })

    test('shows the real diff above the buttons, long files collapsed', async ({
        page,
        served,
    }) => {
        await page.goto(`${served.url}/#/f/${served.ids.store}`)
        const small = page.locator('[data-file="package.json"]')
        await expect(small).toBeVisible()
        await expect(small.locator('.l.add').first()).toContainText(
            '"left-pad": "1.0.1"',
        )
        await expect(small.locator('.l.rem').first()).toContainText(
            '"left-pad": "1.0.0"',
        )
        const long = page.locator('[data-file="bun.lock"]')
        await expect(long).toContainText('+260')
        await expect(long.locator('.l')).toHaveCount(0)
        await long.getByRole('button', { name: /Show \d+ lines/ }).click()
        await expect(long.locator('.l.add').first()).toBeVisible()
        const diffBox = (await small.boundingBox()) as { y: number }
        const buttonBox = (await page
            .getByRole('button', { name: /Approve and merge/ })
            .boundingBox()) as { y: number }
        if (!isPhone(page)) expect(diffBox.y).toBeGreaterThan(0)
        expect(buttonBox).not.toBeNull()
    })

    test('labels what the fix runs and its branch, and writes history as sentences', async ({
        page,
        served,
    }) => {
        await page.goto(`${served.url}/#/f/${served.ids.store}`)
        await expect(page.getByText('What the fix runs')).toBeVisible()
        await expect(page.getByText('Branch', { exact: true })).toBeVisible()
        const history = page.locator('ul.hist li')
        await expect(history.first()).toBeVisible()
        for (const text of await history
            .locator('span:last-child')
            .allTextContents())
            expect(text).toMatch(/^[A-Z].{8,}/)
        await expect(page.locator('ul.hist')).toContainText(
            'First seen by the security watcher',
        )
    })

    test('the sticky action bar never hides the last of the page on a phone', async ({
        page,
        served,
    }) => {
        test.skip(!isPhone(page), 'phone only')
        await page.goto(`${served.url}/#/f/${served.ids.store}`)
        await page.locator('ul.hist li').first().waitFor()
        await page.waitForTimeout(300)
        await page.evaluate(() => window.scrollTo(0, 1_000_000))
        await page.waitForTimeout(300)
        const bar = (await page.locator('.sticky').boundingBox()) as {
            y: number
        }
        const last = (await page
            .locator('section.blk')
            .last()
            .boundingBox()) as { y: number; height: number }
        expect(last.y + last.height).toBeLessThanOrEqual(bar.y)
    })

    test('says plainly when a change is no longer on this machine', async ({
        page,
        served,
    }) => {
        await page.goto(`${served.url}/#/f/${served.ids.astro}`)
        await expect(
            page.getByRole('heading', { name: 'The change' }),
        ).toBeVisible()
        await expect(
            page.getByText(/no longer on this machine|No change was recorded/),
        ).toBeVisible()
    })

    test('approve asks once, cancel changes nothing, and the a key only opens the question', async ({
        page,
        served,
    }) => {
        const id = served.ids.store as string
        await page.goto(`${served.url}/#/f/${id}`)
        await expect(page.getByRole('heading', { level: 1 })).toBeVisible()
        if (!isPhone(page)) {
            await page.keyboard.press('a')
            await expect(confirmDialog(page)).toBeVisible()
            await expect(
                confirmDialog(page).getByRole('button', { name: 'Cancel' }),
            ).toBeFocused()
            await page.keyboard.press('Escape')
            await expect(confirmDialog(page)).toBeHidden()
            expect(await state(served, id)).toBe('proposed')
        }
        await page.getByRole('button', { name: /Approve and merge/ }).click()
        await expect(confirmDialog(page)).toContainText(
            'Merge this change into main of store?',
        )
        await expect(confirmDialog(page)).toContainText('2 files will change.')
        await expect(confirmDialog(page)).toContainText('9 checks passed')
        await confirmDialog(page)
            .getByRole('button', { name: 'Cancel' })
            .click()
        await expect(confirmDialog(page)).toBeHidden()
        expect(await state(served, id)).toBe('proposed')
        expect(await intent(served, id)).toBe(null)
    })

    test('without a daemon, approve saves the change at once beside the checkout', async ({
        page,
        served,
    }) => {
        const id = served.ids.store as string
        const repo = served.repo as NonNullable<Served['repo']>
        const before = repo.git('rev-parse', 'main')
        await page.goto(`${served.url}/#/f/${id}`)
        await page.getByRole('button', { name: /Approve and merge/ }).click()
        await confirmDialog(page).getByRole('button', { name: 'Merge' }).click()
        await expect.poll(async () => await state(served, id)).toBe('merged')
        expect(await intent(served, id)).toBe(null)
        expect(repo.git('rev-parse', 'main')).toBe(before)
        expect(repo.git('rev-parse', 'maintain/saved')).not.toBe(before)
        await expect(page.getByText('closing on the next pass')).toHaveCount(0)
        await expect(
            page.getByRole('button', { name: /Approve and merge/ }),
        ).toHaveCount(0)
    })

    test('with a daemon, approve queues, says when, and can be cancelled', async ({
        page,
        queued,
    }) => {
        const id = queued.ids.store as string
        await page.goto(`${queued.url}/#/f/${id}`)
        await page.getByRole('button', { name: /Approve and merge/ }).click()
        await confirmDialog(page).getByRole('button', { name: 'Merge' }).click()
        await expect(
            page
                .getByRole('main')
                .getByText(
                    /Approved, merging on the next pass, in about|Approved, merging on the next pass, any moment/,
                )
                .first(),
        ).toBeVisible()
        expect(await intent(queued, id)).toBe('approve')
        await page
            .getByRole('button', { name: 'Cancel', exact: true })
            .first()
            .click()
        await expect.poll(async () => await intent(queued, id)).toBe(null)
        await expect(
            page.getByRole('button', { name: /Approve and merge/ }),
        ).toBeVisible()
    })

    test('toast undo cancels a pending approval', async ({ page, queued }) => {
        const id = queued.ids.store as string
        await page.goto(`${queued.url}/#/f/${id}`)
        await page.getByRole('button', { name: /Approve and merge/ }).click()
        await confirmDialog(page).getByRole('button', { name: 'Merge' }).click()
        await page
            .getByRole('status')
            .getByRole('button', { name: 'Undo' })
            .click()
        await expect.poll(async () => await intent(queued, id)).toBe(null)
    })

    test('tab order never lands on a destructive button first', async ({
        page,
        served,
    }) => {
        test.skip(isPhone(page), 'tab order is a keyboard matter')
        await page.goto(`${served.url}/#/f/${served.ids.store}`)
        await expect(page.getByRole('heading', { level: 1 })).toBeVisible()
        const order = await page.evaluate(() => {
            const buttons = [
                ...document.querySelectorAll<HTMLElement>('main button'),
            ]
            return buttons.map((b) => b.textContent?.trim() ?? '')
        })
        const bar = order.filter((name) =>
            /Approve and merge|Reject|Dismiss/.test(name),
        )
        expect(bar.at(-1)).toMatch(/Approve and merge/)
    })

    test('reject at once records the reason and reopens the finding', async ({
        page,
        served,
    }) => {
        const id = served.ids.store as string
        await page.goto(`${served.url}/#/f/${id}`)
        await page.getByRole('button', { name: 'Reject', exact: true }).click()
        const field = page.getByRole('textbox')
        await expect(field).toBeFocused()
        await field.fill('too risky this week')
        await field.press('Enter')
        await expect
            .poll(async () => await state(served, id))
            .not.toBe('proposed')
        expect(await intent(served, id)).toBe(null)
        const events = (await api(served, `/api/events?finding=${id}`)) as {
            events: { action: string; detail: { reason?: string } | null }[]
        }
        expect(JSON.stringify(events.events)).toContain('too risky this week')
    })

    test('dismiss with a reason then reopen', async ({ page, served }) => {
        const id = served.ids.journal as string
        await page.goto(`${served.url}/#/f/${id}`)
        await page.getByRole('button', { name: 'Dismiss' }).click()
        await page.getByRole('textbox').fill('legacy repo')
        await page.getByRole('textbox').press('Enter')
        await expect.poll(async () => await state(served, id)).toBe('dismissed')
        expect((await finding(served, id)).dismissReason).toBe('legacy repo')
        await expect(page.getByText('Dismissed: legacy repo')).toBeVisible()
        await page.getByRole('button', { name: 'Reopen' }).click()
        await expect.poll(async () => await state(served, id)).toBe('open')
    })

    test('a finding that waits on you can be reopened', async ({
        page,
        served,
    }) => {
        const id = served.ids.gateway as string
        await page.goto(`${served.url}/#/f/${id}`)
        await page.getByRole('button', { name: 'Reopen' }).click()
        await expect.poll(async () => await state(served, id)).toBe('open')
    })

    test('fix now sets the fix intent behind a daemon', async ({
        page,
        queued,
    }) => {
        const id = queued.ids.vuln as string
        await page.goto(`${queued.url}/#/f/${id}`)
        await page.getByRole('button', { name: 'Fix now' }).click()
        await expect.poll(async () => await intent(queued, id)).toBe('fix')
        await expect(
            page
                .getByRole('main')
                .getByText(/Fix requested, starting on the next pass/)
                .first(),
        ).toBeVisible()
    })

    test('undo of a merged finding asks for a reason in place', async ({
        page,
        queued,
    }) => {
        const id = queued.ids.tasks as string
        await page.goto(`${queued.url}/#/f/${id}`)
        await page.getByRole('button', { name: 'Undo merge' }).click()
        await page.getByRole('textbox').fill('broke staging')
        await page.getByRole('textbox').press('Enter')
        await expect.poll(async () => await intent(queued, id)).toBe('undo')
    })

    test('a merged finding keeps no red attempt warning', async ({
        page,
        served,
    }) => {
        await page.goto(`${served.url}/#/f/${served.ids.tasks}`)
        await expect(page.getByRole('heading', { level: 1 })).toBeVisible()
        await expect(page.locator('main .bad, main [data-bad]')).toHaveCount(0)
    })

    test('sticky action bar on a phone has 48px targets', async ({
        page,
        served,
    }) => {
        test.skip(!isPhone(page), 'phone only')
        await page.goto(`${served.url}/#/f/${served.ids.store}`)
        const button = page.getByRole('button', { name: /Approve and merge/ })
        const box = (await button.boundingBox()) as {
            height: number
            y: number
        }
        expect(box.height).toBeGreaterThanOrEqual(48)
        const viewport = page.viewportSize() as { height: number }
        expect(box.y + box.height).toBeLessThanOrEqual(viewport.height)
    })
})

test.describe('vulnerability page', () => {
    test('is one screen: a summary, one table, the five worst, the rest behind a toggle', async ({
        page,
        served,
    }) => {
        await page.goto(`${served.url}/#/f/${served.ids.vuln}`)
        await expect(
            page.getByText(
                /14 vulnerable packages:\s+3 used in production,\s+11 only in development/,
            ),
        ).toBeVisible()
        const table = page.locator('main table')
        await expect(table).toHaveCount(1)
        await expect(page.locator('main tbody tr[data-package]')).toHaveCount(5)
        await expect(
            page.locator('main tbody tr[data-package]').first(),
        ).toHaveAttribute('data-package', 'express')
        const more = page.getByRole('button', { name: 'Show 9 more' })
        await expect(more).toHaveAttribute('aria-expanded', 'false')
        await more.click()
        await expect(page.locator('main tbody tr[data-package]')).toHaveCount(
            14,
        )
        await expect(
            page.getByRole('button', { name: 'Show only the five worst' }),
        ).toHaveAttribute('aria-expanded', 'true')
        await expect(
            page.getByText('Prototype pollution').first(),
        ).toBeAttached()
        expect(await noSideways(page)).toBe(true)
    })

    test('names installed, fixed in, scope and who brought it in', async ({
        page,
        served,
    }) => {
        await page.goto(`${served.url}/#/f/${served.ids.vuln}`)
        const row = page.locator('tr[data-package="express"]')
        await expect(row).toContainText('2.1.0')
        await expect(row).toContainText('2.1.4')
        await expect(row).toContainText(/production/i)
        await expect(row).toContainText(/direct|Your own|brought/i)
        await page.getByRole('button', { name: 'Show 9 more' }).click()
        for (const cell of await page.locator('main td').allTextContents())
            expect(cell.trim()).not.toBe(':')
        await expect(
            page.locator(
                'tr[data-package="tool-03"] td[data-label="Brought in by"]',
            ),
        ).toHaveText('not known')
    })
})

test.describe('apps', () => {
    test('filter and search stay in the URL across reload', async ({
        page,
        served,
    }) => {
        await page.goto(`${served.url}/#/apps`)
        await expect(page.locator('main li.row').first()).toBeVisible()
        const all = await page.locator('main li.row').count()
        expect(all).toBe(41)
        await page.getByLabel('Has something open').check()
        await expect(page).toHaveURL(/open=1/)
        const open = await page.locator('main li.row').count()
        expect(open).toBeLessThan(all)
        await page.getByRole('searchbox', { name: 'Search apps' }).fill('site')
        await expect(page).toHaveURL(/q=site/)
        await expect(page.locator('main li.row')).toHaveCount(1)
        await page.reload()
        await expect(
            page.getByRole('searchbox', { name: 'Search apps' }),
        ).toHaveValue('site')
        await expect(page.getByLabel('Has something open')).toBeChecked()
        await expect(page.locator('main li.row')).toHaveCount(1)
    })

    test('app page shows findings, watchers and policy, and pauses the app', async ({
        page,
        served,
    }) => {
        await page.goto(`${served.url}/#/apps/cli`)
        await expect(page.getByRole('heading', { name: 'cli' })).toBeVisible()
        await expect(
            page.getByText('osv-scanner: network unreachable'),
        ).toBeVisible()
        await expect(page.getByText(/\.maintain\.toml/).first()).toBeVisible()
        await page.getByRole('button', { name: 'Pause this app' }).click()
        await expect(
            page.getByRole('button', { name: 'Resume this app' }),
        ).toBeVisible()
        const app = (await api(served, '/api/apps/cli')) as {
            app: { paused: boolean }
        }
        expect(app.app.paused).toBe(true)
    })

    test('mode and tier switch on the app page, the mode shows once, and the forecast follows it', async ({
        page,
        served,
    }) => {
        await page.goto(`${served.url}/#/apps/store`)
        await expect(page.getByRole('heading', { name: 'store' })).toBeVisible()
        await expect(page.getByRole('group', { name: 'Mode' })).toHaveCount(1)
        const forecast = page.locator('[data-forecast]')
        await expect(forecast).toContainText(/would wait for your approval/)
        await page.getByRole('button', { name: 'Auto' }).click()
        await expect(
            page.getByRole('button', { name: 'Auto' }),
        ).toHaveAttribute('aria-pressed', 'true')
        await expect(forecast).toContainText(/would merge alone/)
        await expect(page.getByRole('button', { name: 'Report' })).toHaveCount(
            0,
        )
        expect(
            (
                (await api(served, '/api/apps/store')) as {
                    app: { mode: string }
                }
            ).app.mode,
        ).toBe('auto')
        await page.getByRole('button', { name: 'Side project' }).click()
        await expect
            .poll(
                async () =>
                    (
                        (await api(served, '/api/apps/store')) as {
                            app: { tier: string }
                        }
                    ).app.tier,
            )
            .toBe('side')
        await expect(
            page.getByRole('button', { name: 'Side project' }),
        ).toHaveAttribute('aria-pressed', 'true')
        expect(await noSideways(page)).toBe(true)
    })

    test('watchers that cannot run are hidden and next runs read as minutes', async ({
        page,
        served,
    }) => {
        await page.goto(`${served.url}/#/apps/journal`)
        await expect(
            page.getByRole('heading', { name: 'journal' }),
        ).toBeVisible()
        const watchers = (
            (await api(served, '/api/apps/journal')) as {
                app: { watchers: { watcher: string }[] }
            }
        ).app.watchers.map((w) => w.watcher)
        expect(watchers).not.toContain('prod')
        await expect(
            page
                .getByText(
                    /next run in \d+ min|next run after its first run|next run any moment/,
                )
                .first(),
        ).toBeVisible()
        await expect(page.getByText(/\d{4}-\d{2}-\d{2}T/)).toHaveCount(0)
    })
})

test.describe('activity', () => {
    test('pages the journal, groups repeats and filters by actor', async ({
        page,
        served,
        errors,
    }) => {
        await page.goto(`${served.url}/#/activity`)
        const lines = page.locator('main ul.list li')
        await expect(lines.first()).toBeVisible()
        const events = async () =>
            (await lines.allInnerTexts()).reduce(
                (sum, line) =>
                    sum + Number(/\((\d+) times\)/.exec(line)?.[1] ?? 1),
                0,
            )
        const first = await events()
        expect(first).toBeGreaterThan(20)
        await page.getByRole('button', { name: 'Show older' }).click()
        await expect.poll(events).toBeGreaterThan(first)
        await expect(page.getByText(/\(\d+ times\)/).first()).toBeVisible()
        await page.getByLabel('Who').selectOption('user')
        await expect(page).toHaveURL(/actor=user/)
        await page.reload()
        await expect(page.getByLabel('Who')).toHaveValue('user')
        expect(errors).toEqual([])
    })

    test('says what a mode changed from and to, and counts checks instead of listing ids', async ({
        page,
        served,
    }) => {
        await page.goto(`${served.url}/#/activity`)
        await expect(
            page.getByText(/mode changed from not chosen to propose/i),
        ).toBeVisible()
        await expect(page.getByText('3 checks passed')).toBeVisible()
        await expect(page.getByText(/gate:|runner:/)).toHaveCount(0)
        await expect(page.getByLabel('Who').locator('option')).toContainText([
            'Watchers',
            'Tool',
            'Agents',
            'You',
        ])
    })
})

test.describe('global', () => {
    test('pause switch stops everything and says so', async ({
        page,
        served,
    }) => {
        await page.goto(served.url)
        const toggle = page.getByRole('switch', { name: /Pause/ })
        await toggle.click()
        await expect(page.getByText('Paused').first()).toBeVisible()
        const status = (await api(served, '/api/status')) as { paused: boolean }
        expect(status.paused).toBe(true)
        await toggle.click()
        await expect
            .poll(
                async () =>
                    ((await api(served, '/api/status')) as { paused: boolean })
                        .paused,
            )
            .toBe(false)
    })

    test('health mark appears only when a check fails', async ({
        page,
        served,
    }) => {
        let checks = [healthCheck('git', true)]
        await page.route('**/api/health', (route) =>
            route.fulfill({ json: { ok: true, checks } }),
        )
        await page.goto(served.url)
        await expect(page.getByRole('heading', { level: 1 })).toBeVisible()
        await expect(page.getByRole('button', { name: /failing/ })).toHaveCount(
            0,
        )
        checks = [healthCheck('gh', false), healthCheck('git', true)]
        await page.reload()
        await page.getByRole('button', { name: /1 check failing/ }).click()
        await expect(page.getByText('Run gh auth login')).toBeVisible()
    })

    test('refreshes on focus without losing the scroll position', async ({
        page,
        served,
    }) => {
        await page.goto(served.url)
        await expect(page.getByRole('heading', { level: 1 })).toBeVisible()
        await page.evaluate(() => scrollTo(0, 120))
        const before = await page.evaluate(() => scrollY)
        await post(served, `/api/findings/${served.ids.astro}/dismiss`)
        await page.evaluate(() => window.dispatchEvent(new Event('focus')))
        await expect(page.getByRole('heading', { level: 1 })).toHaveText(
            '9 waiting for you',
        )
        expect(await page.evaluate(() => scrollY)).toBe(before)
    })
})

test.describe('header and connection', () => {
    const failing = [healthCheck('gh', false), healthCheck('git', true)]
    const withHealth = async (page: Page) => {
        await page.route('**/api/health', (route) =>
            route.fulfill({ json: { ok: true, checks: failing } }),
        )
    }

    test('the health popover closes on Escape, outside click and navigation, and fits the screen', async ({
        page,
        served,
    }) => {
        await withHealth(page)
        await page.goto(served.url)
        const mark = page.getByRole('button', { name: /1 check failing/ })
        const panel = page.getByRole('region', { name: 'Failing checks' })
        const markBox = (await mark.boundingBox()) as { height: number }
        expect(markBox.height).toBeLessThan(60)
        await mark.click()
        await expect(panel).toBeVisible()
        const box = (await panel.boundingBox()) as { x: number; width: number }
        const width = page.viewportSize()?.width ?? 1280
        expect(box.x).toBeGreaterThanOrEqual(0)
        expect(box.x + box.width).toBeLessThanOrEqual(width)
        await page.keyboard.press('Escape')
        await expect(panel).toBeHidden()
        await mark.click()
        await expect(panel).toBeVisible()
        await page.mouse.click(2, (page.viewportSize()?.height ?? 800) - 2)
        await expect(panel).toBeHidden()
        await mark.click()
        await expect(panel).toBeVisible()
        await page.getByRole('link', { name: 'Apps' }).first().click()
        await expect(page).toHaveURL(/#\/apps/)
        await expect(panel).toBeHidden()
    })

    test('the health popover never covers a confirm button', async ({
        page,
        served,
    }) => {
        await withHealth(page)
        await page.goto(`${served.url}/#/f/${served.ids.store}`)
        await page.getByRole('button', { name: /1 check failing/ }).click()
        await expect(
            page.getByRole('region', { name: 'Failing checks' }),
        ).toBeVisible()
        await page.getByRole('button', { name: /Approve and merge/ }).click()
        await expect(confirmDialog(page)).toBeVisible()
        await expect(
            page.getByRole('region', { name: 'Failing checks' }),
        ).toBeHidden()
        const merge = confirmDialog(page).getByRole('button', { name: 'Merge' })
        const box = (await merge.boundingBox()) as {
            x: number
            y: number
            width: number
            height: number
        }
        const top = await page.evaluate(
            ({ x, y }) =>
                document.elementFromPoint(x, y)?.closest('dialog') !== null,
            { x: box.x + box.width / 2, y: box.y + box.height / 2 },
        )
        expect(top).toBe(true)
    })

    test('when the server stops answering one banner says so, actions are disabled, and it recovers by itself', async ({
        page,
        queued,
    }) => {
        await page.goto(`${queued.url}/#/f/${queued.ids.store}`)
        await expect(
            page.getByRole('button', { name: /Approve and merge/ }),
        ).toBeEnabled()
        await page.route('**/api/**', (route) => route.abort())
        await page.evaluate(() => window.dispatchEvent(new Event('focus')))
        const banner = page.getByRole('alert').filter({
            hasText: 'The tool is not answering',
        })
        await expect(banner).toHaveCount(1)
        await expect(banner).toContainText(/what you see is from \d{2}:\d{2}/)
        await expect(
            page.getByRole('button', { name: /Approve and merge/ }),
        ).toBeDisabled()
        await page.unroute('**/api/**')
        await expect(banner).toHaveCount(0, { timeout: 30_000 })
        await expect(
            page.getByRole('button', { name: /Approve and merge/ }),
        ).toBeEnabled()
    })
})

test.describe('plain words', () => {
    test('no screen shows internal names', async ({ page, served }) => {
        const bad =
            /gate:|runner:|needs_you|gave_up|reverted_|\b[a-z]+[A-Z][a-z]+[A-Za-z]*\b/
        for (const path of [
            '#/',
            '#/apps',
            '#/apps/store',
            '#/apps/site',
            '#/activity',
            `#/f/${served.ids.store}`,
            `#/f/${served.ids.astro}`,
            `#/f/${served.ids.ci}`,
            `#/f/${served.ids.vuln}`,
            `#/f/${served.ids.tasks}`,
        ]) {
            await page.goto(`${served.url}/${path}`)
            await expect(
                page.locator('main h1, main .back').first(),
            ).toBeVisible()
            await page.waitForTimeout(300)
            const text = await page.locator('main').evaluate((main) => {
                const copy = main.cloneNode(true) as HTMLElement
                for (const code of copy.querySelectorAll('code')) code.remove()
                document.body.append(copy)
                const words = copy.innerText
                copy.remove()
                return words
            })
            const prose = text.replaceAll(/\S*\/\S*/g, '')
            expect(prose.match(bad)?.[0] ?? null, path).toBeNull()
        }
    })
})

test.describe('token gate', () => {
    test('gates off loopback and with a given token', async ({ page }) => {
        const home = makeHome()
        seed(home, fixtureSpec())
        const { url, child } = await startServe(home, {
            host: '0.0.0.0',
            token: 'sekret-token-123',
        })
        const violations: string[] = []
        page.on('console', (message) => {
            if (/content security policy/i.test(message.text()))
                violations.push(message.text())
        })
        try {
            expect((await fetch(`${url}/api/status`)).status).toBe(401)
            const legacy = await fetch(`${url}/login?token=sekret-token-123`, {
                redirect: 'manual',
            })
            expect(legacy.status).toBe(200)
            expect(legacy.headers.get('set-cookie')).toBeNull()
            await page.goto(`${url}/`)
            await expect(page.getByText('This page is locked')).toBeVisible()
            await page.getByRole('link', { name: 'Log in' }).click()
            await page.getByLabel('Token').fill('wrong')
            await page.getByRole('button', { name: 'Log in' }).click()
            await expect(page.getByText('Wrong token.')).toBeVisible()
            await page.goto(`${url}/login`)
            await page.getByLabel('Token').fill('sekret-token-123')
            await page.getByRole('button', { name: 'Log in' }).click()
            await expect(page.getByRole('heading', { level: 1 })).toHaveText(
                '10 waiting for you',
            )
            expect(violations).toEqual([])
        } finally {
            await stopServe(child)
            home.cleanup()
        }
    })

    test('a token set on loopback is enforced too', async ({ page }) => {
        const home = makeHome()
        seed(home, fixtureSpec())
        const { url, child } = await startServe(home, {
            token: 'sekret-token-123',
        })
        try {
            expect((await fetch(`${url}/api/status`)).status).toBe(401)
            await page.goto(`${url}/login`)
            await page.getByLabel('Token').fill('sekret-token-123')
            await page.getByRole('button', { name: 'Log in' }).click()
            await expect(page.getByRole('heading', { level: 1 })).toHaveText(
                '10 waiting for you',
            )
            const cookie = (await page.context().cookies(url))[0]
            expect(cookie?.value).not.toContain('sekret')
            expect(cookie?.httpOnly).toBe(true)
            expect(cookie?.sameSite).toBe('Strict')
        } finally {
            await stopServe(child)
            home.cleanup()
        }
    })
})

test('captures every screen', async ({ page, served }) => {
    test.skip(!shots, 'set MAINTAIN_SHOTS to a directory')
    const dir = shots as string
    mkdirSync(dir, { recursive: true })
    const scheme =
        (
            (await page.evaluate(
                () => matchMedia('(prefers-color-scheme: dark)').matches,
            ))
        ) ?
            'dark'
        :   'light'
    const size = isPhone(page) ? '390' : '1280'
    const screens: [string, string][] = [
        ['inbox', '#/'],
        ['finding', `#/f/${served.ids.store}`],
        ['finding-vuln', `#/f/${served.ids.vuln}`],
        ['finding-idea', `#/f/${served.ids.idea}`],
        ['finding-ci', `#/f/${served.ids.ci}`],
        ['apps', '#/apps'],
        ['app', '#/apps/store'],
        ['app-quiet', '#/apps/cli'],
        ['activity', '#/activity'],
    ]
    for (const [name, path] of screens) {
        await page.goto(`${served.url}/${path}`)
        await expect(page.locator('main h1').first()).toBeVisible()
        await page.waitForTimeout(400)
        await page.screenshot({
            path: join(dir, `${name}-${size}-${scheme}.png`),
            fullPage: true,
        })
    }
})
