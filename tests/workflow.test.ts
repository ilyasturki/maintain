import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import config from '../playwright.config.ts'

const root = join(import.meta.dirname, '..')
const read = (file: string): string => readFileSync(join(root, file), 'utf8')
const workflow = read('.github/workflows/ci.yml')
const pkg = JSON.parse(read('package.json')) as {
    scripts: Record<string, string>
    devDependencies: Record<string, string>
}

const runLines = [...workflow.matchAll(/^\s*run:\s*(.+)$/gm)].map((m) =>
    (m[1] ?? '').trim(),
)

test('every --project the workflow passes exists in the playwright config', () => {
    const defined = (config.projects ?? []).map((p) => p.name)
    const named = [...workflow.matchAll(/--project[= ]([\w-]+)/g)].map(
        (m) => m[1],
    )
    for (const name of named) expect(defined).toContain(name)
})

test('every script the workflow runs is in package.json', () => {
    const called = runLines.flatMap((line) => {
        const m = /^bun run ([\w:-]+)/.exec(line)
        return m ? [m[1] as string] : []
    })
    expect(called.length).toBeGreaterThan(0)
    for (const script of called) expect(pkg.scripts).toHaveProperty(script)
})

test('the workflow pins the Bun version the repo is typed against', () => {
    const pinned = /bun-version:\s*([\d.]+)/.exec(workflow)?.[1]
    expect(pinned).toBe(pkg.devDependencies['@types/bun'])
})

test('the browsers the workflow installs are the ones the config uses', () => {
    const install = runLines.find((line) => line.includes('playwright install'))
    expect(install).toBeDefined()
    const browsers = new Set(
        (config.projects ?? []).map(
            (p) =>
                (p.use as { defaultBrowserType?: string }).defaultBrowserType
                ?? 'chromium',
        ),
    )
    expect([...browsers]).toEqual(['chromium'])
    expect(install).toContain('chromium')
})
