import { existsSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import type { Page } from '@playwright/test'
import type { Home } from '../src/api/product.ts'
import {
    CHATGPT_CODE,
    CHATGPT_LINK,
    CLAUDE_LINK,
    E2E_TOKEN,
    type Served,
    api,
    button,
    expect,
    house,
    makeFolder,
    noSideways,
    onGithub,
    sheet,
    strip,
    test,
    title,
    visit,
} from './support.ts'

const link = (page: Page, name: string | RegExp) =>
    page.getByRole('link', { name, exact: typeof name === 'string' })
const code = (page: Page) => page.getByLabel('The code Claude gave you')
const fileOf = (served: Served, name: string): string =>
    join(served.home.path, name)
const homeOf = (served: Served) => api<Home>(served, '/api/home')

const signingIn = (served: Served) => {
    const pid = readFileSync(fileOf(served, 'login.pid'), 'utf8').trim()
    return (): boolean => existsSync(`/proc/${pid}`)
}

// GitHub's own page, where the person says yes, no, or has to ask someone.
async function githubPage(
    page: Page,
    served: Served,
    answer: () => string,
): Promise<string[]> {
    const opened: string[] = []
    await page.route('https://github.com/**', async (route) => {
        const at = new URL(route.request().url())
        opened.push(at.pathname)
        const back = `${served.url}/github/connected?state=${at.searchParams.get('state')}&${answer()}`
        await route.fulfill({
            contentType: 'text/html',
            body: `<a href="${back.replaceAll('&', '&amp;')}">Allow</a>`,
        })
    })
    return opened
}

test('hosted, from nothing to an app looked after, without a terminal', async ({
    page,
    start,
}) => {
    const served = await start({
        ai: 'out',
        codex: 'out',
        hosted: true,
        ways: ['claude', 'chatgpt', 'key'],
        app: true,
    })
    onGithub(served, 'plant-diary')
    const github = await githubPage(page, served, () => {
        served.outside.github.installations = [
            { id: 42, repositories: ['sam/plant-diary'] },
        ]
        served.github(true)
        return 'installation_id=42'
    })
    await page.goto(served.url)
    await expect(title(page)).toHaveText('An AI looks after your app.')
    await expect(
        page.getByText('Only you see this yellow. Your customers never do.'),
    ).toBeVisible()
    await noSideways(page)
    await button(page, 'Start').click()

    await expect(title(page)).toHaveText('Which one do you pay for already?')
    await expect(link(page, 'Claude')).toBeVisible()
    await expect(link(page, 'Neither')).toBeVisible()
    await noSideways(page)
    await link(page, 'Claude').click()
    await expect(link(page, 'Open Claude’s page')).toHaveAttribute(
        'href',
        CLAUDE_LINK,
    )
    await noSideways(page)
    await code(page).fill('notacode')
    await button(page, 'Continue').click()
    await expect(page.getByText(/^This is not the whole code/)).toBeVisible()
    await code(page).fill('TEST-code#TEST-state')
    await button(page, 'Continue').click()

    await expect(title(page)).toHaveText('Where is your app?')
    await expect(button(page, 'This computer')).toHaveCount(0)
    await expect(page.getByText(/terminal|gh auth/)).toHaveCount(0)
    await expect(button(page, 'Connect GitHub')).toBeVisible()
    await noSideways(page)
    served.outside.github.installations = []
    await button(page, 'Connect GitHub').click()
    await link(page, 'Allow').click()
    expect(github).toEqual(['/apps/maintain-test/installations/new'])

    await expect(title(page)).toHaveText('Where is your app?')
    await page.getByRole('radio', { name: /^bus-times/ }).click()
    await button(page, 'Choose bus-times').click()
    await expect(
        page.getByText(/^GitHub does not let maintain see this app yet\./),
    ).toBeVisible()
    await expect(link(page, 'Choose apps on GitHub')).toHaveAttribute(
        'href',
        'https://github.com/settings/installations/42',
    )
    await page.getByRole('radio', { name: /^plant-diary/ }).click()
    await button(page, 'Choose plant-diary').click()

    await expect(title(page)).toHaveText('Nothing has started yet.')
    await expect(page.getByRole('radio', { name: /^Maintain/ })).toBeChecked()
    await noSideways(page)
    expect((await homeOf(served)).apps).toEqual([])
    await button(page, 'Start looking after plant-diary').click()
    await button(page, 'Back to the app').click()
    await expect(title(page)).toHaveText('plant-diary')
    expect(await homeOf(served)).toMatchObject({
        ai: { engine: 'claude', connected: true, billing: 'plan' },
        apps: [{ name: 'plant-diary', focus: 'maintain', freedom: 'small' }],
    })
})

test('hosted, only a key is asked for until the host turns the rest on', async ({
    page,
    start,
}) => {
    const served = await start({ ai: 'out', codex: 'out', hosted: true })
    await visit(page, served, 'start/ai')
    await expect(title(page)).toHaveText('Give it an AI key.')
    await expect(link(page, 'Claude')).toHaveCount(0)
    await expect(link(page, 'Make a Claude key')).toHaveAttribute(
        'href',
        'https://platform.claude.com/settings/keys',
    )
    await expect(page.getByText('stops for the day at $5')).toBeVisible()
    await noSideways(page)
    const key = page.getByLabel('Your key')
    await key.fill('hello')
    await button(page, 'Use this key').click()
    await expect(page.getByText(/^This does not look like a key/)).toBeVisible()
    served.outside.keyAnswer = 401
    await key.fill('sk-ant-api03-TESTnone')
    await button(page, 'Use this key').click()
    await expect(page.getByText(/^Anthropic refused this key/)).toBeVisible()
    served.outside.keyAnswer = 500
    await button(page, 'Use this key').click()
    await expect(page.getByText(/^Anthropic did not answer/)).toBeVisible()
    served.outside.keyAnswer = 200
    await button(page, 'Use this key').click()
    await expect(title(page)).toHaveText('Where is your app?')
    expect(served.outside.keys).toEqual(
        Array.from({ length: 3 }, () => 'claude sk-ant-api03-TESTnone'),
    )
    const kept = fileOf(served, 'config/maintain/keys/claude')
    expect(statSync(kept).mode & 0o777).toBe(0o600)
    await visit(page, served, 'start/ai')
    await expect(button(page, 'Use Claude')).toBeVisible()
    expect(await page.content()).not.toContain('TEST-key-of-nobody')
})

test('ChatGPT gives a code to type, and the page goes on by itself', async ({
    page,
    start,
}) => {
    const served = await start({ ai: 'out', codex: 'out' })
    await visit(page, served, 'start/ai')
    await link(page, 'ChatGPT').click()
    await expect(page.getByText(CHATGPT_CODE)).toBeVisible()
    await expect(link(page, 'Open ChatGPT’s page')).toHaveAttribute(
        'href',
        CHATGPT_LINK,
    )
    await noSideways(page)
    served.signIns.allow()
    await expect(title(page)).toHaveText('Where is your app?')
    expect((await homeOf(served)).ai).toMatchObject({
        engine: 'codex',
        connected: true,
    })
})

test('a refused sign-in is started again, and Back ends it', async ({
    page,
    start,
}) => {
    const served = await start({ ai: 'out', codex: 'out' })
    served.signIns.login('refuse')
    await visit(page, served, 'start/claude')
    await code(page).fill('TEST-code#TEST-state')
    await button(page, 'Continue').click()
    await expect(
        page.getByText(/^Claude did not accept this sign-in/),
    ).toBeVisible()
    served.signIns.login('in')
    await button(page, 'Start again').click()
    await expect(code(page)).toHaveValue('')

    const running = signingIn(served)
    expect(running()).toBe(true)
    await button(page, 'Back').click()
    await expect.poll(running).toBe(false)
})

test.describe('signed in as a person is', () => {
    // A page being closed sends the browser's cookie, not the header the other tests add.
    test.use({ extraHTTPHeaders: {} })
    test('a sign-in ends with the page that asked for it', async ({
        context,
        start,
    }) => {
        const served = await start({ ai: 'out', codex: 'out' })
        const page = await context.newPage()
        await page.goto(`${served.url}/login`)
        await page.locator('input').fill(E2E_TOKEN)
        await page.keyboard.press('Enter')
        await expect(title(page)).toBeVisible()
        await expect(page).toHaveURL(/\/(#.*)?$/)
        await visit(page, served, 'start/claude')
        await expect(link(page, 'Open Claude’s page')).toBeVisible()
        const running = signingIn(served)
        expect(running()).toBe(true)
        await page.close()
        await expect.poll(running).toBe(false)
    })
})

test('GitHub refused, then waiting for someone else, says so and can be tried again', async ({
    page,
    start,
}) => {
    const served = await start({ hosted: true, app: true })
    let answer = ''
    await githubPage(page, served, () => answer)
    await visit(page, served, 'start/app')
    await button(page, 'Somewhere else').click()
    await expect(page.getByText(/Put my app on GitHub/)).toBeVisible()
    await page.getByLabel('Paste the link').fill('github.com/sam/plant-diary')
    await button(page, 'GitHub').click()
    for (const [said, sentence] of [
        ['', 'GitHub was not connected. Nothing was changed.'],
        ['setup_action=request', /has to say yes/],
    ] as const) {
        answer = said
        await button(page, 'Connect GitHub').click()
        await link(page, 'Allow').click()
        await expect(title(page)).toHaveText('Where is your app?')
        await expect(page.getByText(sentence)).toBeVisible()
        await noSideways(page)
    }
})

test('GitHub connected for one more app leads back to the choice of that app', async ({
    page,
    start,
}) => {
    const served = await start({ ...house(), hosted: true, app: true })
    let allows = false
    await githubPage(page, served, () => {
        if (!allows) return ''
        served.github(true)
        served.outside.github.installations = [
            { id: 42, repositories: ['sam/plant-diary'] },
        ]
        return 'installation_id=42'
    })
    served.outside.github.installations = []
    await visit(page, served, 'start/app')
    await button(page, 'Connect GitHub').click()
    await expect(link(page, 'Allow')).toBeVisible()
    await page.goBack()
    await expect(button(page, 'Connect GitHub')).toBeVisible()
    await visit(page, served, '')
    await page.reload()
    await expect(strip(page)).toBeVisible()
    allows = true
    await visit(page, served, 'start/app')
    await button(page, 'Connect GitHub').click()
    await link(page, 'Allow').click()
    await expect(title(page)).toHaveText('Where is your app?')
    await expect(
        page.getByRole('radio', { name: /^plant-diary/ }),
    ).toBeVisible()
    await visit(page, served, 'apps/lunchbox?open=github')
    await expect(sheet(page)).toContainText('GitHub is connected as sam.')
})

test('with neither, it says what is needed and where', async ({
    page,
    start,
}) => {
    const served = await start({ ai: 'out', codex: 'out' })
    await visit(page, served, 'start/ai')
    await link(page, 'Neither').click()
    await expect(title(page)).toHaveText('You need one of the two.')
    await expect(link(page, 'See Claude')).toHaveAttribute(
        'href',
        'https://claude.ai',
    )
    await noSideways(page)
    await link(page, 'I have one now').click()
    await expect(title(page)).toHaveText('Which one do you pay for already?')
})

test('a sign-in that expired is asked again from the app’s page', async ({
    page,
    start,
}) => {
    const served = await start({ ai: 'in', codex: 'absent' })
    const { path } = makeFolder(served, 'garden-diary')
    await visit(page, served, 'start/app')
    await page.getByRole('radio', { name: /^garden-diary/ }).click()
    await button(page, 'Choose garden-diary').click()
    await button(page, /^Start looking after/).click()
    await button(page, 'Back to the app').click()
    await expect(strip(page)).toBeVisible()
    expect(path).toContain('garden-diary')

    served.ai('out')
    await served.stopServer()
    await served.startServer()
    await page.reload()
    await expect(strip(page)).toHaveText('Claude is not connected.')
    await button(page, 'See').click()
    await button(page, 'See your AI').click()
    await button(page, 'Sign in to Claude').click()
    await code(page).fill('TEST-code#TEST-state')
    await button(page, 'Continue').click()
    await expect(sheet(page).getByText(/your Max plan/)).toBeVisible()
    expect((await homeOf(served)).ai.connected).toBe(true)
})

test('reloading during a sign-in keeps the code already copied', async ({
    page,
    start,
}) => {
    const served = await start({ ai: 'out', codex: 'out' })
    await visit(page, served, 'start/claude')
    await expect(link(page, 'Open Claude’s page')).toBeVisible()
    const running = signingIn(served)
    await page.reload()
    await expect(link(page, 'Open Claude’s page')).toBeVisible()
    expect(running()).toBe(true)
    await code(page).fill('TEST-code#TEST-state')
    await button(page, 'Continue').click()
    await expect(title(page)).toHaveText('Where is your app?')
    expect((await homeOf(served)).ai.connected).toBe(true)
})

test('from the AI’s sheet: another account, and signing out, asked once', async ({
    page,
    start,
}) => {
    const served = await start({ ...house(), ai: 'in', codex: 'out' })
    await visit(page, served, 'apps/lunchbox?open=ai')
    const ai = sheet(page)
    await button(page, 'Use another account').click()
    await expect(link(page, 'Open Claude’s page')).toBeVisible()
    const running = signingIn(served)
    await page.reload()
    await expect(link(page, 'Open Claude’s page')).toBeVisible()
    expect(running()).toBe(true)
    await button(page, 'Not now').click()
    await expect.poll(running).toBe(false)
    expect((await homeOf(served)).ai.connected).toBe(true)
    await button(page, 'Use another account').click()
    await code(page).fill('TEST-code#TEST-state')
    await button(page, 'Continue').click()
    await expect(button(page, 'Use another account')).toBeVisible()

    await button(page, 'Sign out of Claude').click()
    await expect(ai).toContainText('for every program that uses it')
    await noSideways(page)
    await button(page, 'Keep it').click()
    expect((await homeOf(served)).ai.connected).toBe(true)
    await button(page, 'Sign out of Claude').click()
    await button(page, 'Sign out').click()
    await expect(button(page, 'Sign in to Claude')).toBeVisible()
    await expect(button(page, 'Sign out of Claude')).toHaveCount(0)
    expect((await homeOf(served)).ai.connected).toBe(false)
})

const CHORE =
    /terminal|docker|command|\bcli\b|\bnpx?\b|\bbun\b|auth login|codex login|maintain start|\.(toml|json|env|ya?ml|sh)\b|this computer|its computer/i
const saysNoChore = async (page: Page): Promise<void> => {
    await expect(page.locator('body')).not.toContainText(CHORE)
    await expect(page.locator('code')).toHaveCount(0)
    await noSideways(page)
}

test('hosted, a key that stops working is asked for once, until a new one works', async ({
    page,
    start,
}) => {
    const served = await start({ ...house(), hosted: true, ai: 'out' })
    const say = () =>
        page.request.post(`${served.url}/api/projects/lunchbox/say`, {
            data: { text: 'add a map' },
        })
    const giveKey = async (): Promise<void> => {
        await page.getByLabel('Your key').fill('sk-ant-api03-TESTnone')
        await button(page, 'Use this key').click()
        await expect(button(page, 'Give another key')).toBeVisible()
    }
    await visit(page, served, 'apps/lunchbox?open=ai')
    await button(page, 'Give a key').click()
    await giveKey()
    await saysNoChore(page)

    served.signIns.refuse('no credit')
    await say()
    await visit(page, served, 'apps/lunchbox?open=done')
    await expect(sheet(page)).toContainText('Claude is not connected.')
    await saysNoChore(page)
    await button(page, 'See your AI').click()
    await expect(sheet(page)).toContainText('has no credit left')
    await saysNoChore(page)
    served.signIns.refuse(null)
    await button(page, 'Give a key').click()
    await saysNoChore(page)
    await giveKey()
    await visit(page, served, 'apps/lunchbox?open=done')
    await expect(sheet(page)).toContainText('Done before')
    await expect(sheet(page)).not.toContainText('Claude is not connected.')

    await visit(page, served, 'apps/lunchbox?open=ai')
    await button(page, 'Remove the key').click()
    await saysNoChore(page)
    await button(page, 'Remove it').click()
    await expect(button(page, 'Give a key')).toBeVisible()
    expect(existsSync(fileOf(served, 'config/maintain/keys/claude'))).toBe(
        false,
    )
})

test('hosted, the key of the person who hosts it is not offered for removal', async ({
    page,
    start,
}) => {
    const served = await start({ ...house(), hosted: true, ai: 'key' })
    await visit(page, served, 'apps/lunchbox?open=ai')
    await expect(button(page, 'Give another key')).toBeVisible()
    await expect(button(page, 'Remove the key')).toHaveCount(0)
})

test('hosted, no page sends the person to a command', async ({
    page,
    start,
}) => {
    const served = await start({ ...house(), hosted: true })
    for (const [at, shown] of [
        ['start/ai', 'Use Claude'],
        ['start/key', 'Use this key'],
        ['start/app', 'GitHub is not connected'],
        ['apps/lunchbox', 'Sign in with Google.'],
        ['apps/lunchbox?open=ai', 'Give a key'],
        ['apps/lunchbox?open=github', 'GitHub is not connected.'],
        ['apps/lunchbox?open=settings', 'Who does the work'],
        ['apps/lunchbox?open=how', 'How to undo'],
    ] as const) {
        await visit(page, served, at)
        await expect(page.locator('body')).toContainText(shown)
        await saysNoChore(page)
    }
    await visit(page, served, 'apps/lunchbox?open=done')
    await expect(sheet(page)).toContainText('Done before')
    served.stopService()
    await page.reload()
    await expect(sheet(page)).toContainText('Stopped.')
    await expect(sheet(page)).toContainText(
        'The person who hosts it can start it again',
    )
    await saysNoChore(page)
    await served.stopServer()
    await expect(sheet(page)).toContainText('no longer answers')
    await expect(sheet(page)).toContainText(
        'The person who hosts it can start it again',
    )
    await saysNoChore(page)
})

test.describe('hosted, without a session', () => {
    test.use({ extraHTTPHeaders: {} })
    test('a used link says whom to ask, and the password still opens it', async ({
        page,
        start,
    }) => {
        const served = await start({ ...house(), hosted: true })
        await page.goto(`${served.url}/login/${'a'.repeat(48)}`)
        await expect(
            page.getByText(/Ask the person who hosts it/),
        ).toBeVisible()
        await expect(page.getByLabel('Password')).toBeHidden()
        await saysNoChore(page)
        await page.getByText('I have the password').click()
        await page.getByLabel('Password').fill('TEST-wrong')
        await button(page, 'Open').click()
        await expect(page.getByText('This is not the password.')).toBeVisible()
        await saysNoChore(page)
        await page.getByLabel('Password').fill(E2E_TOKEN)
        await button(page, 'Open').click()
        await expect(strip(page)).toBeVisible()
    })
})
