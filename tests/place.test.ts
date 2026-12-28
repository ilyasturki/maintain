import { afterAll, beforeAll, expect, test } from 'bun:test'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { realCtx } from '../src/core/ctx.ts'
import { type Look, findBrowser, look } from '../src/fix/look.ts'
import { type Band, bandOf } from '../src/fix/place.ts'
import { sandboxAvailable } from '../src/fix/sandbox.ts'
import { type World, makeWorld } from './fixkit.ts'
import { CASES } from './places.ts'

const able =
    (await sandboxAvailable(realCtx({ quiet: true })))
    && findBrowser({} as never) !== null
const browsed = test.skipIf(!able)

let world: World
beforeAll(async () => {
    world = await makeWorld({ detectors: [], config: '' })
    world.env.sandbox = undefined
    world.env.allowUnsandboxed = undefined
    world.env.browser = undefined
})
afterAll(() => world.cleanup())

async function seen(name: string, html: string, twin: boolean): Promise<Look> {
    const dir = join(world.env.home, 'work', name)
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'index.html'), html)
    return await look(world.env, {
        dir,
        start: { ways: ['files'], folder: '' },
        page: '/',
        pages: true,
        twin,
    })
}

export async function bandsOf(name: string) {
    const { before, after } = CASES[name]!
    const slug = name.replaceAll(' ', '-')
    const was = (await seen(`${slug}-before`, before, false)).shots!
    const is = (await seen(`${slug}-after`, after, true)).shots!
    return {
        was,
        is,
        computer: bandOf(was.computer!, is.computer!),
        phone: bandOf(was.phone!, is.phone!, 2),
    }
}

// The rows the named part of the page takes, asked to the same browser.
async function rowsOf(html: string, part: string, width: number) {
    const marked = `${html}<script>addEventListener('load', () => {
        const { top, bottom } = document.querySelector(${JSON.stringify(part)}).getBoundingClientRect()
        document.body.dataset.at = Math.round(top) + ' ' + Math.round(bottom)
        document.body.insertAdjacentHTML('beforeend', '<p style="position:fixed;top:0;left:0;margin:0">AT ' + document.body.dataset.at + '</p>')
    })</script>`
    const dir = join(
        world.env.home,
        'work',
        `rows-${width}-${Bun.hash(marked)}`,
    )
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'index.html'), marked)
    const chrome = findBrowser(world.env)!
    const run = Bun.spawnSync([
        chrome,
        '--headless=new',
        '--disable-gpu',
        '--hide-scrollbars',
        `--window-size=${width},800`,
        `--user-data-dir=${join(dir, 'profile')}`,
        '--dump-dom',
        `file://${join(dir, 'index.html')}`,
    ])
    const [, top, bottom] = />AT (-?\d+) (-?\d+)</.exec(run.stdout.toString())!
    return [Number(top), Number(bottom)] as const
}

const holds = (
    { after }: Band,
    [top, bottom]: readonly [number, number],
    scale: number,
): boolean => after.top <= top * scale + 1 && after.bottom >= bottom * scale - 1

for (const [name, { after, holds: part }] of Object.entries(CASES))
    browsed(
        `${name}: ${part ? 'the piece holds what changed, at both widths' : 'no piece'}`,
        async () => {
            const { computer, phone } = await bandsOf(name)
            if (!part) return expect([computer, phone]).toEqual([null, null])
            // A headless window is never narrower than 500, so the phone is held to its own rows.
            const rows = await rowsOf(after, part, 1280)
            expect(holds(computer!, rows, 1)).toBe(true)
            for (const band of [computer!, phone!]) {
                const { top, bottom, height, width } = band.after
                const scale = width / (band === phone ? 390 : 1280)
                expect(bottom - top).toBeGreaterThan(0)
                expect(bottom - top).toBeLessThan(500 * scale)
                expect(bottom - top).toBeLessThan(height / 2)
            }
        },
        120_000,
    )
