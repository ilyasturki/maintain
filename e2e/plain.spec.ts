import {
    FINDINGS,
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
        await visit(page, served, `changes/${served.ids[id]}`)
        await expect(page.getByText(failure)).toHaveCount(1)
        await expect(page.getByText(failure)).toBeInViewport()
        await expect(page.getByText(failureNext)).toBeInViewport()
        await noSideways(page)
    }
    await visit(page, served, `changes/${served.ids.ready}`)
    await expect(button(page, 'Add it')).toBeInViewport()
})

test('a change far down a long page opens the page there', async ({
    page,
    start,
}) => {
    const served = await start(
        house({ working: [], findings: { low: FINDINGS.ready } }),
    )
    const at = (image: string, height: number) => ({
        image: `/api/pictures/${image}`,
        width: 1280,
        height,
        top: 1600,
        bottom: 1700,
    })
    const whole = {
        before: at('long-before-whole.png', 1700),
        after: { ...at('long-after-whole.png', 1900), bottom: 1800 },
    }
    await answering(page, `/api/changes/${served.ids.low}`, {
        place: {
            route: '/',
            phone: whole,
            computer: whole,
        },
    })
    await visit(page, served, 'apps/lunchbox')
    await expect(title(page)).toBeInViewport({ ratio: 1 })
    const piece = page.getByRole('img', { name: 'Lunchbox, with this change' })
    await expect(piece).toBeInViewport()
    await expect(button(page, 'Add it')).toBeInViewport({ ratio: 1 })
    const { y } = (await page.locator('.over').boundingBox())!
    expect(y).toBeLessThan(0)
    await noSideways(page)
    await page.reload()
    await expect(title(page)).toBeInViewport({ ratio: 1 })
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
    await visit(page, served, 'apps/lunchbox?open=done')
    await expect(sheet(page)).toContainText('Set aside.')
    await noSideways(page)
    await sheet(page).getByRole('link', { name: 'Sign in with Google' }).click()
    await expect(title(page)).toHaveText('You turned this down.')
    await button(page, 'Bring it back').click()
    await expect(strip(page)).toBeVisible()
    await visit(page, served, 'apps/lunchbox?open=done')
    await expect(sheet(page)).toContainText('Sign in with Google')
    await expect(sheet(page)).not.toContainText('Set aside.')
})
