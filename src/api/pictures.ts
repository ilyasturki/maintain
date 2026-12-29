import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { type Box, LINE, changedIn } from './png.ts'
import type { Change, Pages, Piece, Place } from './product.ts'
import { isWhole, stemOf } from '../fix/look.ts'
import type { KeptPlace } from '../fix/pictures.ts'

type Seen = Pick<Change, 'before' | 'after' | 'spot'> & {
    told: string | null
    differs?: true
}

const MARGIN = 32
// About what a phone shows of a page at its real size.
const NARROWEST = 360
const WIDEST = 0.5
const LINE_WIDEST = 0.85
const FLATTEST = 2
const TALLEST = 4 / 3
const SCREEN = 1.6

export const pictureUrl = (name: string | null | undefined): string | null =>
    name ? `/api/pictures/${encodeURIComponent(name)}` : null

// What is kept beside a picture, under its name; pictures are named there, not addressed.
function keptBeside<Held>(
    home: string,
    picture: string | null | undefined,
): Held | null {
    if (!picture) return null
    try {
        return JSON.parse(
            readFileSync(
                join(home, 'pictures', `${stemOf(picture)}.json`),
                'utf8',
            ),
        ) as Held
    } catch {
        return null
    }
}

const shown = (piece: Piece | null | undefined): Piece | null =>
    piece?.before && piece.after ?
        {
            before: {
                ...piece.before,
                image: pictureUrl(piece.before.image)!,
            },
            after: { ...piece.after, image: pictureUrl(piece.after.image)! },
        }
    :   null

export function placeOf(
    home: string,
    afterName: string | null | undefined,
): Change['place'] {
    const kept = keptBeside<Place>(home, afterName)
    const [phone, computer] = [shown(kept?.phone), shown(kept?.computer)]
    return kept && (phone || computer) ?
            { route: kept.route, phone, computer }
        :   null
}

// Null once the app has another address than the one pictured.
export function pagesOf(
    home: string,
    name: string | null | undefined,
    address: string | null,
): Pages | null {
    const kept = keptBeside<Pages>(home, name)
    return kept && kept.address === address ?
            {
                ...kept,
                phone: pictureUrl(kept.phone),
                computer: pictureUrl(kept.computer),
            }
        :   null
}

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
    if (wide > whole.width * (box.height > LINE ? WIDEST : LINE_WIDEST))
        return screenOf(box, whole)
    const [x, width] = around(box.x, box.width, wide, whole.width)
    const high = Math.max(needed, Math.round(width / FLATTEST))
    const [y, height] = around(box.y, box.height, high, whole.height)
    return {
        x: x / whole.width,
        y: y / whole.width,
        width: width / whole.width,
        ratio: width / height,
    }
}

// Too large to come close to: the screen it starts on, unless that is the first one.
function screenOf(
    box: Box,
    { width, height }: { width: number; height: number },
): Change['spot'] {
    const screen = width / SCREEN
    if (box.y + box.height <= screen || box.y < screen / 2) return null
    const y = Math.min(box.y - screen / 3, height - screen)
    return { x: 0, y: y / width, width: 1, ratio: SCREEN }
}

export const SAME = 'Nothing you can see has changed.'
const ON_PHONES = 'It changes what is seen on a phone.'
const UNSEEN =
    'The pictures show no change: the page holds more than they can show.'
const MORE = 'The page may hold more than the pictures show.'

// A kept picture never changes under its name, so neither does what two of them show.
const known = new Map<string, Seen>()

export function seenOf(
    home: string,
    beforeName: string | null | undefined,
    afterName: string | null | undefined,
): Seen {
    const [before, after] = [pictureUrl(beforeName), pictureUrl(afterName)]
    const plain: Seen = { before, after, spot: null, told: null }
    if (!beforeName || !afterName) return plain
    const whole = isWhole(beforeName) && isWhole(afterName)
    const none: Seen = { before: null, after: null, spot: null, told: SAME }
    const kept = keptBeside<KeptPlace>(home, afterName)
    const alike: Seen =
        kept?.phone ? { ...none, told: ON_PHONES, differs: true }
            // Past what the pictures hold, something may have changed: the pair would say otherwise.
        : !whole ? { ...plain, before: null, told: UNSEEN }
        : kept?.phoneSame === false ? { ...none, told: MORE }
        : none
    if (beforeName === afterName) return alike
    const key = `${beforeName} ${afterName}`
    const old = known.get(key)
    if (old) return old
    let seen = plain
    try {
        const read = (name: string): Buffer =>
            readFileSync(join(home, 'pictures', name))
        const changed = changedIn(read(beforeName), read(afterName))
        if (changed === 'same') seen = alike
        else if (changed)
            seen = {
                ...plain,
                spot: spotOf(changed.box, changed),
                told: whole ? null : MORE,
                differs: true,
            }
    } catch {
        return plain
    }
    if (known.size > 200) known.clear()
    known.set(key, seen)
    return seen
}
