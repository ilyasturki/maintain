import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { type Page, expect, test as base } from '@playwright/test'
import {
    type Served,
    api,
    fixtureSpec,
    serveFixture,
    startServe,
} from './support.ts'
import { makeHome, seed } from '../tests/kit.ts'

type Fixtures = { served: Served; errors: string[] }

const test = base.extend<Fixtures>({
    served: async ({ browserName: _b }, use) => {
        const served = await serveFixture()
        await use(served)
        served.stop()
    },
    errors: async ({ page }, use) => {
        const errors: string[] = []
        let healthMissing = 0
        page.on('response', (response) => {
            if (
                response.status() === 404
                && response.url().endsWith('/api/health')
            )
                healthMissing += 1
        })
        page.on('console', (message) => {
            if (message.type() !== 'error') return
            const text = message.text()
            if (healthMissing > 0 && text.includes('404')) healthMissing -= 1
            else errors.push(text)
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

test.describe('inbox', () => {
    test('shows each section with its counts', async ({
        page,
        served,
        errors,
    }) => {
        await page.goto(served.url)
        await expect(page.getByRole('heading', { level: 1 })).toHaveText(
            '7 waiting for you',
        )
        await expect(page).toHaveTitle('(7) maintain')
        await expect(
            page.getByRole('heading', { name: 'Fixes to approve' }),
        ).toBeVisible()
        await expect(
            page.getByRole('heading', { name: 'Only you can settle' }),
        ).toBeVisible()
        await expect(
            page.getByRole('heading', { name: 'Done alone' }),
        ).toBeVisible()
        await expect(
            page.getByText('1 vulnerable package: astro'),
        ).toBeVisible()
        await expect(page.getByText('Idea', { exact: true })).toBeVisible()
        await expect(
            page
                .getByText(/20 of 30 apps/)
                .or(page.getByText(/\d+ of \d+ apps have nothing open/)),
        ).toBeVisible()
        await expect(page.getByText('go.sum minor updates')).toBeVisible()
        await expect(page.getByRole('main').getByText(/Scanned/)).toBeVisible()
        expect(errors).toEqual([])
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
            '#/activity',
            `#/f/${id}`,
            `#/f/${served.ids.ci}`,
        ]) {
            await page.goto(`${served.url}/${path}`)
            await expect(
                page.locator('main h1, main .back').first(),
            ).toBeVisible()
            expect(await noSideways(page), path).toBe(true)
        }
        expect(errors).toEqual([])
    })

    test('empty inbox has its own state', async ({ page }) => {
        const home = makeHome()
        seed(home, { apps: [{ id: 'calm' }, { id: 'calmer' }], findings: [] })
        const { url, child } = await startServe(home)
        try {
            await page.goto(url)
            await expect(page.getByRole('heading', { level: 1 })).toHaveText(
                'Nothing waiting',
            )
            await expect(
                page.getByText('All 2 apps have nothing open'),
            ).toBeVisible()
            await expect(page).toHaveTitle('maintain')
            expect(await noSideways(page)).toBe(true)
        } finally {
            child.kill()
            home.cleanup()
        }
    })

    test('keyboard moves, opens and approves on desktop', async ({
        page,
        served,
    }) => {
        test.skip(isPhone(page), 'keys are a desktop feature')
        await page.goto(served.url)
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
        await expect
            .poll(async () => (await finding(served, id)).intent)
            .toBe('approve')
        await expect(
            page
                .getByRole('main')
                .getByText('Approved, merging on the next pass')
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

    test('inline approve and reject on desktop update the store', async ({
        page,
        served,
    }) => {
        test.skip(isPhone(page), 'inline buttons are desktop only')
        await page.goto(served.url)
        const row = page.locator('li.row', { hasText: 'flake inputs' })
        await row.getByRole('button', { name: 'Reject' }).click()
        await expect
            .poll(
                async () =>
                    (await finding(served, served.ids.flake as string)).intent,
            )
            .toBe('reject')
        const astro = page.locator('li.row', {
            hasText: 'vulnerable package: astro',
        })
        await astro.getByRole('button', { name: /Approve/ }).click()
        await expect
            .poll(
                async () =>
                    (await finding(served, served.ids.astro as string)).intent,
            )
            .toBe('approve')
    })

    test('undo on a done item asks for the revert', async ({
        page,
        served,
    }) => {
        await page.goto(served.url)
        const row = page.locator('li.row', { hasText: 'go.sum minor updates' })
        await row.getByRole('button', { name: 'Undo' }).click()
        await expect
            .poll(
                async () =>
                    (await finding(served, served.ids.tasks as string)).intent,
            )
            .toBe('undo')
        await expect(
            row.getByText('Undo requested, reverting on the next pass'),
        ).toBeVisible()
    })
})

test.describe('finding', () => {
    test('shows evidence, fix, receipt, cost, branch and history', async ({
        page,
        served,
        errors,
    }) => {
        await page.goto(`${served.url}/#/f/${served.ids.astro}`)
        await expect(page.getByRole('heading', { level: 1 })).toContainText(
            '1 vulnerable package: astro',
        )
        await expect(
            page.getByRole('cell', { name: 'GHSA-aaaa-1111' }),
        ).toBeVisible()
        await expect(page.getByText('bun update astro')).toBeVisible()
        await expect(page.getByText('package.json').first()).toBeVisible()
        await expect(page.getByText('Tests before')).toBeVisible()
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

    test('approve applies at once, shows the pending intent and can be cancelled', async ({
        page,
        served,
    }) => {
        const id = served.ids.astro as string
        await page.goto(`${served.url}/#/f/${id}`)
        await page.getByRole('button', { name: /Approve and merge/ }).click()
        await expect(
            page
                .getByRole('main')
                .getByText('Approved, merging on the next pass')
                .first(),
        ).toBeVisible()
        expect((await finding(served, id)).intent).toBe('approve')
        await page
            .getByRole('button', { name: 'Cancel', exact: true })
            .first()
            .click()
        await expect
            .poll(async () => (await finding(served, id)).intent)
            .toBe(null)
        await expect(
            page.getByRole('button', { name: /Approve and merge/ }),
        ).toBeVisible()
    })

    test('toast undo cancels a pending approval', async ({ page, served }) => {
        const id = served.ids.astro as string
        await page.goto(`${served.url}/#/f/${id}`)
        await page.getByRole('button', { name: /Approve and merge/ }).click()
        await page
            .getByRole('status')
            .getByRole('button', { name: 'Undo' })
            .click()
        await expect
            .poll(async () => (await finding(served, id)).intent)
            .toBe(null)
    })

    test('reject with a reason keeps the intent and records the reason', async ({
        page,
        served,
    }) => {
        const id = served.ids.astro as string
        await page.goto(`${served.url}/#/f/${id}`)
        await page.getByRole('button', { name: 'Reject', exact: true }).click()
        const field = page.getByRole('textbox')
        await expect(field).toBeFocused()
        await field.fill('too risky this week')
        await field.press('Enter')
        await expect
            .poll(async () => (await finding(served, id)).intent)
            .toBe('reject')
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
        await expect
            .poll(async () => (await finding(served, id)).state)
            .toBe('dismissed')
        expect((await finding(served, id)).dismissReason).toBe('legacy repo')
        await expect(page.getByText('Dismissed: legacy repo')).toBeVisible()
        await page.getByRole('button', { name: 'Reopen' }).click()
        await expect
            .poll(async () => (await finding(served, id)).state)
            .toBe('open')
    })

    test('a finding that waits on you can be reopened', async ({
        page,
        served,
    }) => {
        const id = served.ids.gateway as string
        await page.goto(`${served.url}/#/f/${id}`)
        await page.getByRole('button', { name: 'Reopen' }).click()
        await expect
            .poll(async () => (await finding(served, id)).state)
            .toBe('open')
    })

    test('fix now sets the fix intent', async ({ page, served }) => {
        const id = served.ids.journal as string
        await page.goto(`${served.url}/#/f/${id}`)
        await page.getByRole('button', { name: 'Fix now' }).click()
        await expect
            .poll(async () => (await finding(served, id)).intent)
            .toBe('fix')
        await expect(
            page
                .getByRole('main')
                .getByText('Fix requested, starting on the next pass')
                .first(),
        ).toBeVisible()
    })

    test('undo of a merged finding asks for a reason in place', async ({
        page,
        served,
    }) => {
        const id = served.ids.tasks as string
        await page.goto(`${served.url}/#/f/${id}`)
        await page.getByRole('button', { name: 'Undo merge' }).click()
        await page.getByRole('textbox').fill('broke staging')
        await page.getByRole('textbox').press('Enter')
        await expect
            .poll(async () => (await finding(served, id)).intent)
            .toBe('undo')
    })

    test('sticky action bar on a phone has 48px targets', async ({
        page,
        served,
    }) => {
        test.skip(!isPhone(page), 'phone only')
        await page.goto(`${served.url}/#/f/${served.ids.astro}`)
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

test.describe('apps', () => {
    test('filter and search stay in the URL across reload', async ({
        page,
        served,
    }) => {
        await page.goto(`${served.url}/#/apps`)
        await expect(page.locator('main li.row').first()).toBeVisible()
        const all = await page.locator('main li.row').count()
        expect(all).toBe(40)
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

    test('app page shows findings, watchers, policy and pauses the app', async ({
        page,
        served,
    }) => {
        await page.goto(`${served.url}/#/apps/cli`)
        await expect(page.getByRole('heading', { name: 'cli' })).toBeVisible()
        await expect(
            page.getByText('osv-scanner: network unreachable'),
        ).toBeVisible()
        await expect(page.getByText(/\.maintain\.toml/).first()).toBeVisible()
        await expect(page.getByText('Not chosen yet')).toBeVisible()
        await page.getByRole('button', { name: 'Propose' }).click()
        await expect(
            page.getByRole('button', { name: 'Propose' }),
        ).toHaveAttribute('aria-pressed', 'true')
        expect(
            (
                (await api(served, '/api/apps/cli')) as {
                    app: { mode: string }
                }
            ).app.mode,
        ).toBe('propose')
        await page.getByRole('button', { name: 'Pause this app' }).click()
        await expect(
            page.getByRole('button', { name: 'Resume this app' }),
        ).toBeVisible()
        const app = (await api(served, '/api/apps/cli')) as {
            app: { paused: boolean }
        }
        expect(app.app.paused).toBe(true)
    })
})

test.describe('activity', () => {
    test('pages the journal and filters by actor', async ({
        page,
        served,
        errors,
    }) => {
        await page.goto(`${served.url}/#/activity`)
        const lines = page.locator('main ul.list li')
        await expect(lines.first()).toBeVisible()
        const first = await lines.count()
        expect(first).toBe(30)
        await page.getByRole('button', { name: 'Show older' }).click()
        await expect.poll(() => lines.count()).toBeGreaterThan(first)
        await page.getByLabel('Who').selectOption('user')
        await expect(page).toHaveURL(/actor=user/)
        await page.reload()
        await expect(page.getByLabel('Who')).toHaveValue('user')
        expect(errors).toEqual([])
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
        await post(served, `/api/findings/${served.ids.journal}/dismiss`)
        await page.evaluate(() => window.dispatchEvent(new Event('focus')))
        await expect(page.getByRole('heading', { level: 1 })).toHaveText(
            '6 waiting for you',
        )
        expect(await page.evaluate(() => scrollY)).toBe(before)
    })
})

test.describe('token gate', () => {
    test('refuses off loopback without a token, and gates with one', async ({
        page,
    }) => {
        const home = makeHome()
        seed(home, fixtureSpec())
        await expect(startServe(home, { host: '0.0.0.0' })).rejects.toThrow()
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
                '7 waiting for you',
            )
            expect(violations).toEqual([])
        } finally {
            child.kill()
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
                '7 waiting for you',
            )
            const cookie = (await page.context().cookies(url))[0]
            expect(cookie?.value).not.toContain('sekret')
            expect(cookie?.httpOnly).toBe(true)
            expect(cookie?.sameSite).toBe('Strict')
        } finally {
            child.kill()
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
        ['finding', `#/f/${served.ids.astro}`],
        ['finding-ci', `#/f/${served.ids.ci}`],
        ['apps', '#/apps'],
        ['app', '#/apps/cli'],
        ['activity', '#/activity'],
    ]
    for (const [name, path] of screens) {
        await page.goto(`${served.url}/${path}`)
        await expect(page.locator('main h1').first()).toBeVisible()
        await page.waitForTimeout(400)
        await page.screenshot({
            path: join(dir, `${name}-${size}-${scheme}.png`),
            fullPage: false,
        })
    }
})
