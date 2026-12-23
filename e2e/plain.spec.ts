import { FINDINGS, ago, expect, house, noSideways, test } from './support.ts'

const failure =
    'The place your app is kept did not answer, so nothing was changed.'
const failureNext = 'Check your connection, then try again.'

test('a press that failed says so beside its button, whatever the change is', async ({
    page,
    start,
}) => {
    const { ready, online, idea, question } = FINDINGS
    const failed = <T extends { change: object }>(finding: T) => ({
        ...finding,
        change: { ...finding.change, failure, failureNext },
    })
    const served = await start(
        house({
            findings: {
                ready: failed(ready),
                online: failed(online),
                idea: failed(idea),
                question: failed(question),
            },
            working: [],
        }),
    )
    for (const id of ['ready', 'online', 'idea', 'question']) {
        await page.goto(`${served.url}/#/changes/${served.ids[id]}`)
        await expect(page.getByText(failure)).toHaveCount(1)
        await expect(page.getByText(failure)).toBeInViewport()
        await expect(page.getByText(failureNext)).toBeInViewport()
        await noSideways(page)
    }
    await page.goto(`${served.url}/#/changes/${served.ids.ready}`)
    await expect(page.getByRole('alert')).toContainText(failure)
    await expect(
        page.getByRole('button', { name: 'Put it online' }),
    ).toBeInViewport()
})

test('a change below the first screen opens on it, and tapped shows the whole page', async ({
    page,
    start,
}) => {
    const served = await start(
        house({
            findings: {
                low: {
                    ...FINDINGS.ready,
                    change: {
                        ...FINDINGS.ready.change,
                        beforePicture: 'long-before-whole.png',
                        afterPicture: 'long-after-whole.png',
                    },
                },
            },
        }),
    )
    await page.goto(`${served.url}/#/changes/${served.ids.low}`)
    await expect(page.getByText('Nothing you can see')).toHaveCount(0)
    const pane = page.getByRole('button', { name: /this change After$/ })
    const picture = pane.getByRole('img')
    await expect
        .poll(async () => (await picture.boundingBox())?.height ?? 0)
        .toBeGreaterThan(200)
    const shown = await pane.boundingBox()
    const whole = await picture.boundingBox()
    const added = (whole?.y ?? 0) + ((whole?.height ?? 0) * 1770) / 1900
    expect(added).toBeGreaterThan(shown?.y ?? 0)
    expect(added).toBeLessThan((shown?.y ?? 0) + (shown?.height ?? 0))
    await noSideways(page)
    await pane.click()
    const full = page.getByRole('dialog').getByRole('img').last()
    const box = await full.boundingBox()
    expect((box?.height ?? 0) / (box?.width ?? 1)).toBeCloseTo(1900 / 1280, 1)
})

test('a change set aside is found on its app, and brought back from there', async ({
    page,
    start,
}) => {
    const at = ago(5)
    const { ready } = FINDINGS
    const served = await start(
        house({
            findings: {
                aside: {
                    ...ready,
                    state: 'dismissed',
                    branch: null,
                    change: { ...ready.change, refusedAt: at },
                    events: [{ ts: at, action: 'dismissed' }],
                },
            },
            working: [],
        }),
    )
    await page.goto(`${served.url}/#/apps/lunchbox`)
    await page.getByRole('button', { name: /^What was done/ }).click()
    const sheet = page.getByRole('dialog')
    await expect(sheet).toContainText('Sign in with Google')
    await expect(sheet).toContainText('Set aside.')
    await noSideways(page)
    await sheet.getByRole('button', { name: 'Bring it back' }).click()
    await expect(sheet).not.toContainText('Sign in with Google')
})
