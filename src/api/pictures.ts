import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { type Box, changedIn } from './png.ts'
import type { Change } from './product.ts'

type Seen = Pick<Change, 'before' | 'after' | 'spot'> & { same: boolean }

const MARGIN = 32
// About what a phone shows of a page at its real size.
const NARROWEST = 360
const WIDEST = 0.5
const FLATTEST = 2
const TALLEST = 4 / 3

export const pictureUrl = (name: string | null | undefined): string | null =>
    name ? `/api/pictures/${encodeURIComponent(name)}` : null

function around(start: number, length: number, wanted: number, whole: number) {
    const size = Math.min(whole, Math.max(length, wanted))
    const from = Math.round(start + length / 2 - size / 2)
    return [Math.max(0, Math.min(whole - size, from)), size] as const
}

export function spotOf(
    box: Box,
    whole: { width: number; height: number },
): Change['spot'] {
    const needed = box.height + 2 * MARGIN
    const wide = Math.round(
        Math.max(NARROWEST, box.width + 2 * MARGIN, needed * TALLEST),
    )
    if (wide > whole.width * WIDEST) return null
    const [x, width] = around(box.x, box.width, wide, whole.width)
    const high = Math.max(needed, Math.round(width / FLATTEST))
    const [y, height] = around(box.y, box.height, high, whole.height)
    return {
        x: x / whole.width,
        y: y / whole.height,
        width: width / whole.width,
        height: height / whole.height,
        ratio: width / height,
    }
}

// A kept picture never changes under its name, so neither does what two of them show.
const known = new Map<string, Seen>()

export function seenOf(
    home: string,
    beforeName: string | null | undefined,
    afterName: string | null | undefined,
): Seen {
    const [before, after] = [pictureUrl(beforeName), pictureUrl(afterName)]
    const plain: Seen = { before, after, spot: null, same: false }
    if (!beforeName || !afterName) return plain
    const none: Seen = { before: null, after: null, spot: null, same: true }
    if (beforeName === afterName) return none
    const key = `${beforeName} ${afterName}`
    const old = known.get(key)
    if (old) return old
    let seen = plain
    try {
        const read = (name: string): Buffer =>
            readFileSync(join(home, 'pictures', name))
        const changed = changedIn(read(beforeName), read(afterName))
        if (changed === 'same') seen = none
        else if (changed)
            seen = { ...plain, spot: spotOf(changed.box, changed) }
    } catch {
        return plain
    }
    if (known.size > 200) known.clear()
    known.set(key, seen)
    return seen
}
