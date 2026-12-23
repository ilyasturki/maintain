import { FINDINGS, expect, house, noSideways, test } from './support.ts'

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
