import { afterAll, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { buildSite } from '../site/build.ts'

const root = resolve(import.meta.dir, '..')
const readme = join(root, 'README.md')

const folder = mkdtempSync(join(tmpdir(), 'maintain-site-'))
afterAll(() => rmSync(folder, { recursive: true, force: true }))

async function built(options: Parameters<typeof buildSite>[0] = {}) {
    const out = await buildSite({ out: join(folder, 'site'), ...options })
    const read = (file: string) => Bun.file(join(out, file)).text()
    return {
        out,
        index: await read('index.html'),
        run: await read('run.html'),
        css: await read('look.css'),
    }
}

test('the folder holds all its pages ask for, each with its licence', async () => {
    const { out, index, run, css } = await built()
    const asked = [
        ...`${index}${run}`.matchAll(/(?:href|src|content)="([\w./-]+\.\w+)"/g),
        ...css.matchAll(/url\(([^)]+)\)/g),
    ].map((found) => found[1]!)
    expect(asked).toContain('img/preview.png')
    expect(asked.filter((file) => !existsSync(join(out, file)))).toEqual([])
    const pictures = await Bun.file(join(out, 'img/LICENSE')).text()
    for (const file of readdirSync(join(out, 'img')))
        if (file !== 'LICENSE') expect(pictures).toContain(file)
    for (const file of readdirSync(join(out, 'fonts')))
        if (file.endsWith('.woff2'))
            expect(
                existsSync(
                    join(out, 'fonts', file.replace('.woff2', '-OFL.txt')),
                ),
            ).toBe(true)
})

test('another name reaches the pages, their titles and their previews', async () => {
    const { index, run } = await built({ name: 'Otherwise' })
    expect(index).toContain('<title>Otherwise: ')
    expect(index).toContain('property="og:title" content="Otherwise: ')
    expect(index).toContain('property="og:site_name" content="Otherwise"')
    expect(`${index}${run}`).not.toContain('maintain')
})

test('a link preview gets the whole address of its picture', async () => {
    const { index } = await built({ address: 'https://example.com/' })
    expect(index).toContain('content="https://example.com/img/preview.png"')
})

test('the page says to start it as the README does', async () => {
    const { run } = await built()
    const start = /<code>(bun install[^<]*)<\/code>/.exec(run)![1]!
    const told = await Bun.file(readme).text()
    expect(told).toContain(start)
    expect(told).toContain('\n## On Ubuntu\n')
})

test('with no address of the code yet, the steps start from a copy of it', async () => {
    const { run } = await built({ source: null })
    expect(run).not.toContain('git clone')
    expect(run).not.toMatch(/href="(?!\.\/|look\.css|data:|fonts\/)/)
    const command = Bun.spawnSync(['bun', 'site/build.ts'], { cwd: root })
    expect(command.stdout.toString()).toContain('site/settings.ts')
})

test('once the address of the code is set, the steps download it from there', async () => {
    const source = 'https://example.com/someone/thing.git'
    const { run } = await built({ source })
    expect(run.replaceAll('<wbr />', '')).toContain(
        `git clone ${source}\ncd thing<`,
    )
    expect(run).toContain(`href="${source}#on-ubuntu"`)
    expect(run).toContain(`href="${source}#start"`)
})
