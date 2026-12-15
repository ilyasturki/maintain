import { type ChildProcess, spawn } from 'node:child_process'
import { resolve } from 'node:path'
import { expect, test } from '@playwright/test'
import { cli, makeHome, makeRepo } from '../tests/kit.ts'

const root = resolve(import.meta.dirname, '..')

function startServe(
    env: Record<string, string>,
): Promise<{ url: string; child: ChildProcess }> {
    const child = spawn(
        'bun',
        [resolve(root, 'src/cli.ts'), 'serve', '--port', '0'],
        {
            env: { ...process.env, ...env },
            stdio: ['ignore', 'pipe', 'inherit'],
        },
    )
    return new Promise((done, fail) => {
        let output = ''
        child.stdout?.on('data', (chunk: Buffer) => {
            output += chunk.toString()
            const match = /listening on (http:\/\/\S+)/.exec(output)
            if (match) done({ url: match[1] as string, child })
        })
        child.on('exit', (code) =>
            fail(new Error(`maintain serve exited with ${code}`)),
        )
    })
}

test('a finding shows up in the page and disappears once dismissed through the API', async ({
    page,
}) => {
    const home = makeHome()
    const repo = makeRepo({ files: { 'package.json': '{}' } })
    expect(cli(home, ['add', repo.path]).code).toBe(0)
    expect(cli(home, ['scan', '--watcher', 'hygiene']).code).toBe(0)
    const { url, child } = await startServe(home.env)
    try {
        await page.goto(url)
        const finding = page.getByText('No README at the repository root')
        await expect(finding).toBeVisible()
        await expect(page.getByRole('heading', { name: 'work' })).toBeVisible()
        expect(
            await page.evaluate(
                () => document.documentElement.scrollWidth <= window.innerWidth,
            ),
        ).toBe(true)

        const list = (await (
            await page.request.get(`${url}/api/findings`)
        ).json()) as { findings: { id: string }[] }
        const [first] = list.findings
        expect(list.findings).toHaveLength(1)
        const refused = await page.request.post(
            `${url}/api/findings/${first?.id}/dismiss`,
        )
        expect(refused.status()).toBe(403)
        const dismissed = await page.request.post(
            `${url}/api/findings/${first?.id}/dismiss`,
            {
                headers: { 'x-maintain': '1', origin: url },
            },
        )
        expect(dismissed.ok()).toBe(true)

        await page.reload()
        await expect(page.getByText('No open findings.')).toBeVisible()
        await expect(finding).toHaveCount(0)
    } finally {
        child.kill()
        repo.cleanup()
        home.cleanup()
    }
})
