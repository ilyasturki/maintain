import type { Page, Request } from '@playwright/test'
import type { Home } from '../src/api/product.ts'
import {
    APPS,
    api,
    expect,
    house,
    noSideways,
    strip,
    test,
    title,
    visit,
} from './support.ts'

const REFUSED = 'This is a dry run, so nothing was changed'

const PRESSED =
    ':is(button, input[type=radio], input[type=checkbox]):not([inert] *):visible:enabled'

async function fillIn(page: Page): Promise<void> {
    for (const field of await page
        .locator('textarea, input:not([type=radio], [type=checkbox])')
        .all()) {
        if (!(await field.isVisible()) || !(await field.isEditable())) continue
        const type = await field.getAttribute('type')
        await field.fill(
            type === 'number' ? '7'
            : type === 'range' ? '50'
            : type === 'url' ? 'https://test.example'
            : 'TEST',
        )
        await field.blur()
    }
}

test('every button of a dry run answers that nothing was changed', async ({
    page,
    start,
    colorScheme,
}) => {
    test.skip(colorScheme === 'dark', 'the colours change no button')
    test.setTimeout(240_000)
    const served = await start({ ...house(), dry: true })
    const home = async () => {
        const { apps, needsYou, status } = await api<Home>(served, '/api/home')
        // The next time is counted from now, so it moves by itself.
        return JSON.parse(
            JSON.stringify({ apps, needsYou, status }, (key, value) =>
                key === 'next' && value ? { ...value, at: null } : value,
            ),
        ) as unknown
    }
    const before = await home()

    const pressed = new Set<string>()
    const sent = new Map<string, number>()
    const waited = new Set<Request>()
    page.on('request', (request) => {
        const path = new URL(request.url()).pathname
        if (path.startsWith('/api/') && !path.endsWith('/live'))
            waited.add(request)
    })
    page.on('requestfailed', (request) => waited.delete(request))
    page.on('requestfinished', async (request) => {
        const answer = await request.response()
        if (request.method() === 'POST' && answer)
            sent.set(new URL(request.url()).pathname, answer.status())
        waited.delete(request)
    })
    const settled = async (): Promise<void> => {
        await page.evaluate(() => new Promise(requestAnimationFrame))
        await expect
            .poll(() => [...waited].map((request) => request.url()))
            .toEqual([])
        await page.evaluate(() => new Promise(requestAnimationFrame))
    }
    const refused = async (): Promise<void> => {
        if ([...sent.values()].includes(403))
            await expect(page.getByText(REFUSED).first()).toBeVisible()
        for (const [path, status] of sent) {
            pressed.add(path.replace(/(projects|changes)\/[^/]+\//, '$1/:id/'))
            expect([path, status]).toEqual([path, 403])
        }
        sent.clear()
    }
    const app = `#/apps/${APPS[0]?.id}`
    const places = [
        '#/start/ai',
        '#/start/claude',
        '#/start/key',
        '#/start/app',
        ...[
            'done',
            'waiting',
            'apps',
            'ask',
            'settings',
            'job',
            'rules',
            'address',
            'ai',
            'how',
            'remove',
        ].map((sheet) => `${app}?open=${sheet}`),
        ...APPS.map(({ id }) => `#/apps/${id}`),
        ...Object.values(served.ids).map((id) => `#/changes/${id}`),
    ]
    for (const place of places) {
        const open = async (): Promise<number> => {
            await page.goto('about:blank')
            waited.clear()
            await page.goto(`${served.url}/${place}`)
            await expect(title(page).last()).toBeVisible()
            if (place.includes('?open='))
                await expect(page.getByRole('dialog')).toBeVisible()
            await settled()
            return page.locator(PRESSED).count()
        }
        const press = async (at: number): Promise<void> => {
            await open()
            await fillIn(page)
            await settled()
            await refused()
            const button = page.locator(PRESSED).nth(at)
            if (!(await button.count())) return
            // A choice is pressed on its words.
            const choice = (await button.getAttribute('type')) === 'radio'
            await (choice ? button.locator('..') : button).click({
                timeout: 3000,
            })
            await settled()
            await refused()
        }
        const count = await open()
        // A question may open while its page is read: what it hides is read again.
        for (let at = 0; at < count; at++)
            await expect(() => press(at)).toPass({ timeout: 60_000 })
    }
    expect([...pressed]).toEqual(
        expect.arrayContaining([
            '/api/home/pause',
            '/api/projects/:id/pause',
            '/api/projects/:id/say',
            '/api/projects/:id/freedom',
            '/api/projects/:id/rules',
            '/api/projects/:id/url',
            '/api/projects/:id/remove',
            '/api/changes/:id/accept',
            '/api/changes/:id/refuse',
            '/api/changes/:id/online',
        ]),
    )
    expect(await home()).toEqual(before)
})

test('the page says that it is a dry run wherever it is opened', async ({
    page,
    start,
}) => {
    const served = await start({ ...house(), dry: true })
    await visit(page, served, 'apps/lunchbox')
    await expect(page.getByRole('main')).toContainText('maintain, dry run')
    await noSideways(page)
    await page.getByRole('button', { name: 'No thanks' }).click()
    await expect(page.getByRole('alert')).toContainText(REFUSED)
    await visit(page, served, 'apps/clubcalendar')
    await page.getByRole('button', { name: 'Not now' }).click()
    await expect(strip(page)).toBeVisible()
    await visit(page, served, 'start/ai')
    await expect(page.getByRole('main')).toContainText('maintain, dry run')
})
