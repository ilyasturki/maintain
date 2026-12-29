import { afterAll, beforeAll, expect, test } from 'bun:test'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { realCtx } from '../src/core/ctx.ts'
import { type Look, findBrowser, look } from '../src/fix/look.ts'
import { type Band, bandOf, movingOf } from '../src/fix/place.ts'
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

async function seen(name: string, html: string, twins: 1 | 2): Promise<Look> {
    const dir = join(world.env.home, 'work', name)
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'index.html'), html)
    return await look(world.env, {
        dir,
        start: { ways: ['files'], folder: '' },
        page: '/',
        pages: true,
        twins,
    })
}

export async function bandsOf(name: string) {
    const { before, after } = CASES[name]!
    const slug = name.replaceAll(' ', '-')
    const was = (await seen(`${slug}-before`, before, 1)).shots!
    const is = (await seen(`${slug}-after`, after, 2)).shots!
    const moving: [Set<number>, Set<number>] = [movingOf(was), movingOf(is)]
    return {
        was,
        is,
        computer: bandOf(was.computer!, is.computer!, moving),
        phone: bandOf(was.phone!, is.phone!, moving, 2),
    }
}

// The rows the named part of the page takes at this width, asked to the same browser.
async function rowsOf(html: string, part: string, width: number) {
    const dir = join(world.env.home, 'work', `rows-${width}-${Bun.hash(html)}`)
    mkdirSync(dir, { recursive: true })
    // A headless window is never narrower than 500: the page is held in a frame.
    const framed = `<iframe style="width:${width}px;height:800px;border:0" srcdoc="${html.replaceAll('&', '&amp;').replaceAll('"', '&quot;')}"></iframe><script>
        const frame = document.querySelector('iframe')
        frame.onload = () => {
            const { top, bottom } = frame.contentDocument.querySelector(${JSON.stringify(part)}).getBoundingClientRect()
            document.body.append('AT ' + Math.round(top) + ' ' + Math.round(bottom) + ' ')
        }
    </script>`
    writeFileSync(join(dir, 'index.html'), framed)
    const chrome = findBrowser(world.env)!
    const run = Bun.spawnSync([
        chrome,
        '--headless=new',
        '--no-sandbox',
        '--disable-gpu',
        '--hide-scrollbars',
        '--window-size=1400,900',
        `--user-data-dir=${join(dir, 'profile')}`,
        '--dump-dom',
        `file://${join(dir, 'index.html')}`,
    ])
    const found = /AT (-?\d+) (-?\d+) /.exec(run.stdout.toString())
    if (!found)
        throw new Error(
            `Chrome gave no rows, exit ${run.exitCode} ${run.signalCode ?? ''}: ${run.stderr.toString()}`,
        )
    const [, top, bottom] = found
    return [Number(top), Number(bottom)] as const
}

const holds = (
    { after }: Band,
    [top, bottom]: readonly [number, number],
    scale: number,
): boolean => after.top <= top * scale + 1 && after.bottom >= bottom * scale - 1

for (const [name, { after, holds: part, phoneOnly }] of Object.entries(CASES))
    browsed(
        `${name}: ${part ? 'the piece holds what changed, where it is seen' : 'no piece'}`,
        async () => {
            const { computer, phone } = await bandsOf(name)
            if (!part) return expect([computer, phone]).toEqual([null, null])
            if (phoneOnly) expect(computer).toBeNull()
            for (const [band, width, scale] of [
                ...(phoneOnly ? [] : [[computer, 1280, 1] as const]),
                [phone, 390, 2] as const,
            ]) {
                expect(band).not.toBeNull()
                const rows = await rowsOf(after, part, width)
                expect(holds(band!, rows, scale)).toBe(true)
                const { top, bottom, height } = band!.after
                expect(bottom - top).toBeLessThan(500 * scale)
                expect(bottom - top).toBeLessThan(height / 2)
                const { before } = band!
                const more = bottom - top - (before.bottom - before.top)
                expect(Math.abs(more)).toBeLessThan(200 * scale)
            }
        },
        120_000,
    )
