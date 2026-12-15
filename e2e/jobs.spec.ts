import { expect, test as base } from '@playwright/test'
import { type Served, api, serveFixture } from './support.ts'

const test = base.extend<{ served: Served }>({
    served: async ({ browserName: _b }, use) => {
        const served = await serveFixture({
            apps: [{ id: 'shop', stacks: ['bun'] }],
            runs: [],
            findings: [
                {
                    app: 'shop',
                    watcher: 'jobs',
                    detector: 'job/todo-budget',
                    kind: 'check',
                    subject: 'todo-count',
                    severity: 'low',
                    fix: 'manual',
                    title: 'TODO and FIXME notes grew from 4 to 9',
                    detail: 'From your job todo-budget.\n\nDelete the baseline to accept the new count.',
                },
                {
                    app: 'shop',
                    watcher: 'jobs',
                    detector: 'job/auth-on-routes',
                    kind: 'agent',
                    subject: 'src/server.ts:abc',
                    severity: 'high',
                    fix: 'agent',
                    title: 'DELETE /admin/notes wipes every note without checking the caller',
                    detail: 'From your job auth-on-routes.\n\nThe route has no token check.\n\nsrc/server.ts:17-20',
                },
            ],
        })
        await use(served)
        await served.stop()
    },
})

test('findings from your own jobs show like any other finding, and an agent remark waits for you', async ({
    page,
    served,
}) => {
    const errors: string[] = []
    page.on('pageerror', (error) => errors.push(error.message))
    await page.goto(served.url)
    await expect(
        page.getByText('DELETE /admin/notes wipes every note').first(),
    ).toBeVisible()
    const all = (await api(served, '/api/findings?state=all')) as {
        findings: { id: string; title: string }[]
    }
    const check = all.findings.find((f) => f.title.startsWith('TODO'))
    await page.goto(`${served.url}/#/f/${check?.id}`)
    await expect(page.getByText('From your job todo-budget.')).toBeVisible()
    expect(errors).toEqual([])
})
