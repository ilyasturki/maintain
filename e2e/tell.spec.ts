import { appendFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { BrowserContext, Page } from '@playwright/test'
import type { Telling } from '../src/api/product.ts'
import { browser, mailServer, readMail } from '../tests/tell-kit.ts'
import {
    E2E_TOKEN,
    type Served,
    api,
    button,
    expect,
    house,
    makeFolder,
    noSideways,
    sheet,
    test,
} from './support.ts'

// The headless shell refuses notifications whatever is granted.
test.use({ channel: 'chromium' })

const ENDPOINT = 'https://push.example.net/e2e'

// Never a real push service: the browser hands out a subscription of our own.
async function stubPush(context: BrowserContext): Promise<void> {
    await context.grantPermissions(['notifications'])
    await context.addInitScript((subscription) => {
        const made = () => ({
            endpoint: subscription.endpoint,
            toJSON: () => subscription,
            unsubscribe: async () => {
                localStorage.removeItem('stub-push')
                return true
            },
        })
        PushManager.prototype.subscribe = async () => {
            localStorage.setItem('stub-push', '1')
            return made() as unknown as PushSubscription
        }
        PushManager.prototype.getSubscription = async () =>
            localStorage.getItem('stub-push') ?
                (made() as unknown as PushSubscription)
            :   null
        Notification.requestPermission = async () => 'granted'
    }, browser(ENDPOINT).subscription)
}

function offerMail(served: Served, port: number): void {
    const password = join(served.home.path, 'mail-password')
    writeFileSync(password, 'TEST-mail-secret\n')
    appendFileSync(
        join(
            served.home.env.XDG_CONFIG_HOME as string,
            'maintain',
            'config.toml',
        ),
        `\n[notify.mail]\nfrom = "maintain@example.org"\nserver = "smtp://maintain@127.0.0.1:${port}"\npasswordFile = "${password}"\n`,
    )
}

// The page's own cookie is what the worker's script is fetched with.
async function signIn(page: Page, served: Served): Promise<void> {
    await page.context().request.post(`${served.url}/login`, {
        form: { token: E2E_TOKEN },
    })
}

const shot = async (page: Page, name: string): Promise<void> => {
    const into = process.env.CAPTURES
    if (!into) return
    const { width } = page.viewportSize()!
    const theme = await page.evaluate(() =>
        matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light',
    )
    await page.screenshot({
        path: join(
            into,
            `after-${name}-${width < 700 ? 'phone' : 'desktop'}-${theme}.png`,
        ),
        animations: 'disabled',
    })
}

const telling = (served: Served) => api<Telling>(served, '/api/push')

test('a person is told on this device and by mail, each turned on and off', async ({
    page,
    context,
    start,
}) => {
    const mail = await mailServer()
    await stubPush(context)
    const served = await start(house())
    offerMail(served, mail.port)
    await signIn(page, served)

    await page.goto(`${served.url}/#/?open=settings`)
    const row = button(page, /^How it tells you/)
    await expect(row).toContainText('Not yet')
    await shot(page, 'settings')
    await row.click()
    await expect(
        page.getByRole('heading', { name: 'How should it reach you?' }),
    ).toBeVisible()
    await expect(page.getByText('Each morning')).toHaveCount(0)
    await shot(page, 'tell')
    await noSideways(page)

    await button(page, 'Tell me when something needs me').click()
    await expect(sheet(page)).toContainText('You are told here')
    expect((await telling(served)).devices).toEqual([ENDPOINT])

    await page.getByLabel('Your mail address').fill('ada@example.com')
    await button(page, 'Send me a first mail').click()
    await expect(sheet(page)).toContainText(
        'Press the link in the mail sent to ada@example.com.',
    )
    await shot(page, 'tell-waiting')
    const link = /http:\S+\/mail\/confirm\?k=[\w-]+/.exec(
        readMail(mail.mails[0]!.data).text,
    )![0]
    const other = await context.newPage()
    await other.goto(link)
    await shot(other, 'mail-confirm')
    await button(other, 'Yes, write to me').click()
    await expect(other.getByRole('heading', { name: 'Done.' })).toBeVisible()
    await other.close()
    await expect(sheet(page)).toContainText('Mail goes to ada@example.com.')

    const summary = page.getByRole('checkbox', {
        name: 'A summary, if something happened',
    })
    await expect(summary).not.toBeChecked()
    await summary.check()
    await page.getByLabel('Hour of the summary').selectOption('7')
    await page.getByRole('radio', { name: 'By mail' }).check()
    await expect
        .poll(async () => (await telling(served)).summary)
        .toEqual({ on: true, by: 'mail', hour: 7 })
    await page.reload()
    await expect(summary).toBeChecked()
    await expect(page.getByLabel('Hour of the summary')).toHaveValue('7')
    await expect(page.getByRole('radio', { name: 'By mail' })).toBeChecked()
    await noSideways(page)
    await shot(page, 'tell-all')
    await sheet(page).evaluate((node) => node.scrollTo(0, node.scrollHeight))
    await shot(page, 'tell-all-end')

    await button(page, 'Stop the mails').click()
    await expect(page.getByLabel('Your mail address')).toBeVisible()
    await button(page, 'Stop telling me here').click()
    await expect(button(page, 'Tell me when something needs me')).toBeVisible()
    await expect.poll(async () => (await telling(served)).devices).toEqual([])
    mail.stop()
})

test('the last choice on the summary stays, for its box and how it comes', async ({
    page,
    start,
}) => {
    const mail = await mailServer()
    const served = await start(house())
    offerMail(served, mail.port)
    const headers = { authorization: `Bearer ${E2E_TOKEN}` }
    const { subscription } = browser(ENDPOINT)
    await page.request.post(`${served.url}/api/push`, {
        headers,
        data: { subscription },
    })
    await page.request.post(`${served.url}/api/mail`, {
        headers,
        data: { address: 'ada@example.com' },
    })
    await page.goto(
        /http:\S+\/mail\/confirm\?k=[\w-]+/.exec(
            readMail(mail.mails[0]!.data).text,
        )![0],
    )
    await button(page, 'Yes, write to me').click()
    await expect(page.getByRole('heading', { name: 'Done.' })).toBeVisible()

    // The next save is answered only on release.
    const hold = async () => {
        let release = (): void => {}
        const released = new Promise<void>((resolve) => (release = resolve))
        const sent: unknown[] = []
        await page.unroute('**/api/summary')
        await page.route('**/api/summary', async (route) => {
            sent.push(route.request().postDataJSON())
            if (sent.length > 1) return route.continue()
            const response = await route.fetch()
            await released
            await route.fulfill({ response })
        })
        return { sent, release: () => release() }
    }
    const summary = async () => (await telling(served)).summary
    const box = page.getByRole('checkbox', {
        name: 'A summary, if something happened',
    })
    const way = (name: string) => page.getByRole('radio', { name })
    await page.goto(`${served.url}/#/?open=tell`)

    const boxed = await hold()
    await box.check()
    await expect.poll(() => boxed.sent.length).toBe(1)
    await box.uncheck()
    boxed.release()
    await expect.poll(() => boxed.sent.length).toBe(2)
    await expect.poll(async () => (await summary()).on).toBe(false)
    await expect(box).not.toBeChecked()

    await box.check()
    await expect.poll(async () => (await summary()).on).toBe(true)
    await page.reload()
    await expect(way('By notification')).toBeChecked()
    const ways = await hold()
    await way('By mail').check()
    await expect.poll(() => ways.sent.length).toBe(1)
    await way('By notification').check()
    ways.release()
    await expect.poll(() => ways.sent.length).toBe(2)
    await expect.poll(async () => (await summary()).by).toBe('push')
    await expect(way('By notification')).toBeChecked()
    await page.reload()
    await expect(box).toBeChecked()
    await expect(way('By notification')).toBeChecked()
    mail.stop()
})

test('nothing is said to be sent while the page only looks', async ({
    page,
    start,
}) => {
    const mail = await mailServer()
    const served = await start(house())
    offerMail(served, mail.port)
    await page.goto(`${served.url}/#/?open=settings`)
    const row = button(page, /^How it tells you/)
    await expect(row).toContainText('Not yet')
    await page.route('**/api/push', () => {})
    await row.click()
    await expect(button(page, 'Send me a first mail')).toBeEnabled()
    mail.stop()
})

test('a notification shows what needs the person, and leads to it', async ({
    page,
    context,
    start,
}) => {
    await stubPush(context)
    const served = await start(house())
    await signIn(page, served)
    await page.goto(`${served.url}/#/?open=tell`)
    await button(page, 'Tell me when something needs me').click()
    await expect(sheet(page)).toContainText('You are told here')

    const cdp = await context.newCDPSession(page)
    const registrations: string[] = []
    cdp.on('ServiceWorker.workerRegistrationUpdated', (event) => {
        for (const each of event.registrations)
            registrations.push(each.registrationId)
    })
    await cdp.send('ServiceWorker.enable')
    await expect.poll(() => registrations.length).toBeGreaterThan(0)
    const pushes: string[] = []
    cdp.on(
        'BackgroundService.backgroundServiceEventReceived',
        ({ backgroundServiceEvent }) =>
            pushes.push(backgroundServiceEvent.eventName),
    )
    const service = 'pushMessaging'
    await cdp.send('BackgroundService.startObserving', { service })
    await cdp.send('BackgroundService.setRecording', {
        service,
        shouldRecord: true,
    })
    await cdp.send('ServiceWorker.deliverPushMessage', {
        origin: served.url,
        registrationId: registrations[0]!,
        data: JSON.stringify({
            title: 'maintain',
            body: 'Nobody can pay on Kiln Lane since 9:02.',
            path: '#/?open=away',
            tag: '#/?open=away',
        }),
    })
    // Chromium drops a notification whose list is asked for while it is being shown.
    await expect.poll(() => pushes).toContain('Push event completed')
    expect(
        await page.evaluate(async () => {
            const worker = await navigator.serviceWorker.ready
            return (await worker.getNotifications()).map(
                ({ title, body, data }) => [title, body, data],
            )
        }),
    ).toEqual([
        ['maintain', 'Nobody can pay on Kiln Lane since 9:02.', '#/?open=away'],
    ])

    // Pressing it, as the worker hears it.
    await context.serviceWorkers()[0]!.evaluate(async () => {
        const worker = self as unknown as {
            registration: ServiceWorkerRegistration
            NotificationEvent: new (type: string, init: object) => Event
            dispatchEvent(event: Event): void
        }
        const [notification] = await worker.registration.getNotifications()
        worker.dispatchEvent(
            new worker.NotificationEvent('notificationclick', { notification }),
        )
    })
    await expect(page).toHaveURL(`${served.url}/#/?open=away`)
    await expect(sheet(page).getByRole('heading', { level: 1 })).toContainText(
        /wait|away|well/,
    )
    await shot(page, 'from-notification')
})

test('the first app brings the offer once, and never a question of the browser', async ({
    page,
    context,
    start,
}) => {
    await stubPush(context)
    await page.addInitScript(() => {
        Notification.requestPermission = async () => {
            localStorage.setItem('asked', '1')
            return 'granted'
        }
    })
    const served = await start()
    makeFolder(served, 'garden-diary')
    await signIn(page, served)
    await page.goto(served.url)
    await button(page, 'Start').click()
    await button(page, 'Use Claude').click()
    await page.getByRole('radio', { name: /^garden-diary/ }).check()
    await button(page, 'Choose garden-diary').click()
    await page.getByRole('radio', { name: /^Maintain/ }).check()
    await button(page, 'Start looking after garden-diary').click()

    await expect(
        page.getByRole('heading', {
            name: 'It will need your yes now and then.',
        }),
    ).toBeVisible()
    await noSideways(page)
    await shot(page, 'offer')
    expect(await page.evaluate(() => localStorage.getItem('asked'))).toBeNull()
    await button(page, 'Back to the app').click()
    await expect(sheet(page)).toHaveCount(0)
    await page.reload()
    await expect(page.getByRole('status')).toBeVisible()
    await expect(sheet(page)).toHaveCount(0)
})

test('an iPhone is told the gesture, and a page without https offers nothing', async ({
    browser: chromium,
    start,
}) => {
    const served = await start(house())
    const iphone = await chromium.newContext({
        userAgent:
            'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15',
        viewport: { width: 390, height: 844 },
        extraHTTPHeaders: { authorization: `Bearer ${E2E_TOKEN}` },
    })
    const page = await iphone.newPage()
    await page.goto(`${served.url}/#/?open=tell`)
    await expect(sheet(page)).toContainText(
        'press Share, then Add to Home Screen',
    )
    await expect(button(page, 'Tell me when something needs me')).toHaveCount(0)
    await shot(page, 'tell-iphone')

    await iphone.addInitScript(() => {
        Object.defineProperty(window, 'isSecureContext', { value: false })
    })
    await page.goto(`${served.url}/#/?open=settings`)
    await page.reload()
    await expect(button(page, /^Its web address/)).toBeVisible()
    await expect(button(page, /^How it tells you/)).toHaveCount(0)
    await iphone.close()
})
