import { afterEach, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { deflateSync } from 'node:zlib'
import { SAME, seenOf } from '../src/api/pictures.ts'
import { changedIn } from '../src/api/png.ts'
import { type Shape, drawn } from './drawn.ts'

const homes: string[] = []
afterEach(() => {
    for (const home of homes.splice(0)) rmSync(home, { recursive: true })
})

const button: Shape = {
    x: 900,
    y: 600,
    width: 120,
    height: 40,
    color: [200, 30, 30],
}
const word = (x: number, color: Shape['color'] = [0, 0, 0]): Shape[] => [
    { x, y: 300, width: 40, height: 7, color },
    { x: x + 4, y: 307, width: 30, height: 7, color },
]
const page = (...shapes: Shape[]) => drawn(shapes, 1280, 800)

function seen(
    before: Buffer,
    after: Buffer,
    whole = '-whole',
    beside?: object,
) {
    const home = mkdtempSync(join(tmpdir(), 'spot-'))
    homes.push(home)
    mkdirSync(join(home, 'pictures'))
    const id = home.replace(/\W/g, '')
    const names = [`${id}-a${whole}.png`, `${id}-b${whole}.png`] as const
    writeFileSync(join(home, 'pictures', names[0]), before)
    writeFileSync(join(home, 'pictures', names[1]), after)
    if (beside)
        writeFileSync(
            join(home, 'pictures', `${id}-b.json`),
            JSON.stringify(beside),
        )
    return seenOf(home, ...names)
}

test('the box that changed is found, whatever filter the picture uses', () => {
    const changed = changedIn(page(), page(button))
    expect(changed).toMatchObject({
        box: { x: 900, y: 600, width: 120, height: 40 },
    })
})

test('a small change opens on its part, at its real size on a phone', () => {
    const { before, after, spot, told } = seen(
        page(button),
        page({ ...button, color: [30, 120, 30] }),
    )
    expect([before, after].every(Boolean)).toBe(true)
    expect(told).toBeNull()
    expect((spot?.width ?? 0) * 1280).toBe(360)
    const right = ((spot?.x ?? 0) + (spot?.width ?? 0)) * 1280
    expect((spot?.x ?? 1) * 1280).toBeLessThan(900)
    expect(right).toBeGreaterThan(1020)
    expect(right).toBeLessThanOrEqual(1280)
    expect(spot?.ratio).toBe(2)
})

test('a change at the edge keeps the part inside the page', () => {
    const { spot } = seen(
        page(),
        page({ ...button, x: 1260, y: 790, width: 20, height: 10 }),
    )
    expect((spot?.x ?? 0) + (spot?.width ?? 0)).toBeCloseTo(1)
    expect(((spot?.y ?? 0) + 1 / 3.55 / 2) * 1280).toBeCloseTo(800, -1)
})

test('a change inside a line shows the words around it, not the next column', () => {
    const line = [...word(200), ...word(250), ...word(300)]
    const { spot } = seen(
        page(...line, ...word(350), ...word(900)),
        page(...line, ...word(350, [200, 30, 30]), ...word(900)),
    )
    const x = (spot?.x ?? 1) * 1280
    expect(x).toBeLessThan(200)
    expect(x + (spot?.width ?? 0) * 1280).toBeGreaterThan(390)
    expect(x + (spot?.width ?? 0) * 1280).toBeLessThan(900)
})

test('a change across the page is shown whole', () => {
    const wide = { ...button, x: 0, width: 1280 }
    expect(seen(page(), page(wide))).toMatchObject({ spot: null, told: null })
})

test('two pictures nobody can tell apart are not shown', () => {
    const nearly = { ...button, color: [252, 252, 252] as Shape['color'] }
    expect(seen(page(), page(nearly))).toEqual({
        before: null,
        after: null,
        spot: null,
        told: 'Nothing you can see has changed.',
    })
    const one = 'one-whole.png'
    expect(seenOf('/nowhere', one, one).told).toContain('Nothing you can see')
})

test('pictures cut short never say that nothing changed', () => {
    const alone = {
        before: null,
        spot: null,
        told: 'The pictures show no change: the page holds more than they can show.',
    }
    expect(seen(page(), page(), '')).toMatchObject(alone)
    expect(seenOf('/nowhere', 'one.png', 'one.png')).toEqual({
        ...alone,
        after: '/api/pictures/one.png',
    })
    expect(seen(page(), page(button), '').told).toBe(
        'The page may hold more than the pictures show.',
    )
})

const tall = (height: number, ...shapes: Shape[]) => drawn(shapes, 1280, height)

test('a small change far down the page opens on its part', () => {
    const low = { ...button, y: 2400 }
    const { spot } = seen(
        tall(3000, low),
        tall(3000, { ...low, color: [30, 120, 30] }),
    )
    const top = (spot?.y ?? 0) * 1280
    expect(top).toBeLessThan(2400)
    expect(
        top + ((spot?.width ?? 0) * 1280) / (spot?.ratio ?? 1),
    ).toBeGreaterThan(2440)
})

test('something added at the end is seen, and opens on the screen it starts on', () => {
    const line = { ...button, x: 0, width: 1280, y: 1500 }
    const { spot, told } = seen(tall(1500), tall(1560, line))
    expect(told).toBeNull()
    expect(spot).toMatchObject({ x: 0, width: 1 })
    const top = (spot?.y ?? 0) * 1280
    expect(top).toBeCloseTo(1560 - 800)
})

test('pictures that cannot be read or compared are shown whole', () => {
    const odd = Buffer.from('not a picture')
    expect(seen(odd, page())).toMatchObject({ spot: null, told: null })
    expect(seen(drawn([]), page())).toMatchObject({ spot: null, told: null })
    const cut = page(button).subarray(0, 200)
    expect(seen(cut, page())).toMatchObject({ spot: null, told: null })
    expect(seenOf('/nowhere', 'a.png', 'b.png').before).not.toBeNull()
})

test('a picture that claims no width is never unpacked', () => {
    const empty = (height: number) => {
        const picture = Buffer.from(page())
        picture.writeUInt32BE(0, 16)
        picture.writeUInt32BE(height, 20)
        const packed = deflateSync(Buffer.alloc(height))
        const chunk = Buffer.alloc(packed.length + 12)
        chunk.writeUInt32BE(packed.length, 0)
        chunk.write('IDAT', 4, 'latin1')
        packed.copy(chunk, 8)
        return Buffer.concat([picture.subarray(0, 33), chunk])
    }
    expect(changedIn(empty(500), empty(500))).toBe('same')
    expect(changedIn(empty(500), empty(501))).toBeNull()
    const other = Buffer.concat([empty(500), Buffer.alloc(1)])
    expect(changedIn(empty(500), other)).toBeNull()
})

test('the same on a computer is not said the same when a phone shows otherwise', () => {
    const both = (beside?: object) => seen(page(), page(), '-whole', beside)
    const told = (beside?: object) => both(beside).told
    expect(told()).toBe(SAME)
    expect(told({ phone: null, phoneSame: true })).toBe(SAME)
    expect(both({ phone: {}, phoneSame: false })).toMatchObject({
        told: 'It changes what is seen on a phone.',
        differs: true,
    })
    expect(told({ phone: null, phoneSame: false })).not.toBe(SAME)
})
