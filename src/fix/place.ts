import { type Image, decode } from '../api/png.ts'

export type Shot = {
    picture: Buffer
    // The top and bottom of each block and line of text, in the page's own pixels.
    boxes: [number, number][]
    // The same version loaded again: what differs there moves by itself.
    twin: Buffer | null
}

export type Side = {
    width: number
    height: number
    top: number
    bottom: number
}
export type Band = { before: Side; after: Side }

// Rows `a0..a1` of one picture stand where rows `b0..b1` of the other do.
type Hunk = { a0: number; a1: number; b0: number; b1: number }
type Span = [number, number] | undefined

const VISIBLE = 8
// Past it, too much differs for any piece of the page to mean something.
const MOST_EDITS = 4000
const MOST_OF_PAGE = 0.5
// In the page's own pixels: a block taller than this holds other blocks, and a piece taller than that no screen shows.
const BLOCK = 480
const PIECE = 1000
// About half a line of text: what is this close to a moving part moves with it.
const GLYPH = 8
// Changes closer than this are one place.
const NEAR = 32
// Boxes rounded outwards overlap their neighbours by this much, which is not a cut through them.
const ROUNDED = 2

const row = ({ data, width, size }: Image, y: number): Buffer =>
    data.subarray(y * width * size, (y + 1) * width * size)

// Rows that are the same bytes share a number, so that two kinds of row are compared once.
function rowsOf(
    a: Image,
    b: Image,
    skip: Span[],
): (i: number, j: number) => boolean {
    const kinds = new Map<string, number>()
    const kindOf = (image: Image, y: number, masked?: Span): number => {
        const key = `${Bun.hash(row(image, y))} ${masked}`
        const kind = kinds.get(key) ?? kinds.size
        kinds.set(key, kind)
        return kind
    }
    const inA = Array.from({ length: a.height }, (_, y) => kindOf(a, y))
    const inB = Array.from({ length: b.height }, (_, y) =>
        kindOf(b, y, skip[y]),
    )
    const known = new Map<number, boolean>()
    return (i, j) => {
        const pair = inA[i]! * (a.height + b.height) + inB[j]!
        let same = known.get(pair)
        if (same === undefined) {
            same = !apart(row(a, i), row(b, j), a.size, skip[j], true)
            known.set(pair, same)
        }
        return same
    }
}

// The first and last column of a row that differ, the masked ones left out.
function apart(
    a: Buffer,
    b: Buffer,
    size: number,
    skip?: Span,
    firstOnly = false,
): Span {
    if (a.equals(b)) return undefined
    let first = -1
    let last = -1
    for (let i = 0; i < a.length; i++) {
        const gap = (a[i] as number) - (b[i] as number)
        if (gap <= VISIBLE && gap >= -VISIBLE) continue
        const x = Math.floor(i / size)
        if (skip && x >= skip[0] && x < skip[1]) continue
        if (first < 0) first = x
        last = x
        if (firstOnly) break
    }
    return first < 0 ? undefined : [first, last + 1]
}

// Myers: the fewest rows taken out and put in, so that what only moved down is not a change. Null past `MOST_EDITS`.
function hunksOf(
    n: number,
    m: number,
    same: (i: number, j: number) => boolean,
    fewest = MOST_EDITS,
): Hunk[] | null {
    let head = 0
    while (head < n && head < m && same(head, head)) head++
    let tail = 0
    while (
        tail < n - head
        && tail < m - head
        && same(n - 1 - tail, m - 1 - tail)
    )
        tail++
    const [x0, y0, lx, ly] = [head, head, n - head - tail, m - head - tail]
    if (lx === 0 && ly === 0) return []
    const most = Math.min(lx + ly, fewest)
    const reach = new Int32Array(2 * most + 3)
    const trace: Int32Array[] = []
    let edits = -1
    for (let d = 0; d <= most && edits < 0; d++) {
        trace.push(reach.slice(most + 1 - d, most + 2 + d))
        for (let k = -d; k <= d; k += 2) {
            const at = most + 1 + k
            let x =
                k === -d || (k !== d && reach[at - 1]! < reach[at + 1]!) ?
                    reach[at + 1]!
                :   reach[at - 1]! + 1
            let y = x - k
            while (x < lx && y < ly && same(x0 + x, y0 + y)) {
                x++
                y++
            }
            reach[at] = x
            if (x >= lx && y >= ly) {
                edits = d
                break
            }
        }
    }
    if (edits < 0) return null
    const hunks: Hunk[] = []
    let [x, y] = [lx, ly]
    for (let d = edits; d > 0; d--) {
        const before = trace[d]!
        const k = x - y
        const down =
            k === -d || (k !== d && before[d + k - 1]! < before[d + k + 1]!)
        const from = down ? k + 1 : k - 1
        const px = before[d + from]!
        const py = px - from
        const step = {
            a0: x0 + px,
            a1: x0 + px + (down ? 0 : 1),
            b0: y0 + py,
            b1: y0 + py + (down ? 1 : 0),
        }
        const next = hunks[0]
        if (next && next.a0 === step.a1 && next.b0 === step.b1) {
            next.a0 = step.a0
            next.b0 = step.b0
        } else hunks.unshift(step)
        x = px
        y = py
    }
    return hunks
}

// The columns of each row of `shot` that are not the same in its second load.
function moving(shot: Image, twin: Image | null): Span[] {
    const spans: Span[] = Array.from({ length: shot.height })
    if (!twin || twin.width !== shot.width || twin.size !== shot.size)
        return spans
    const hunks = hunksOf(shot.height, twin.height, rowsOf(shot, twin, []))
    if (!hunks) return spans.fill([0, shot.width])
    for (const { a0, a1, b0, b1 } of hunks)
        for (let i = a0; i < a1; i++) {
            const j = b0 + i - a0
            spans[i] =
                j < b1 ?
                    apart(row(shot, i), row(twin, j), shot.size)
                :   [0, shot.width]
        }
    return boxed(spans, shot.width)
}

// A moving thing is one rectangle: from one load to the other its pixels do not move on the same rows.
function boxed(spans: Span[], width: number): Span[] {
    const out: Span[] = Array.from({ length: spans.length })
    let box:
        { top: number; bottom: number; left: number; right: number } | undefined
    const fill = () => {
        if (!box) return
        const span: Span = [
            Math.max(0, box.left - GLYPH),
            Math.min(width, box.right + GLYPH),
        ]
        for (let y = box.top - GLYPH; y <= box.bottom + GLYPH; y++)
            if (y >= 0 && y < out.length) out[y] = span
    }
    for (const [y, span] of spans.entries()) {
        if (!span) continue
        if (box && y - box.bottom <= GLYPH) {
            box.bottom = y
            box.left = Math.min(box.left, span[0])
            box.right = Math.max(box.right, span[1])
            continue
        }
        fill()
        box = { top: y, bottom: y, left: span[0], right: span[1] }
    }
    fill()
    return out
}

// How many pixels a place puts before the eye: the larger one matters most.
function weightOf(a: Image, b: Image, hunk: Hunk, skip: Span[]): number {
    const { a0, a1, b0, b1 } = hunk
    let sum = 0
    for (let k = 0; k < Math.max(a1 - a0, b1 - b0); k++) {
        const [i, j] = [a0 + k, b0 + k]
        const paired = i < a1 && j < b1
        const image = j < b1 ? b : a
        const line = row(image, j < b1 ? j : i)
        const span = apart(
            line,
            paired ?
                row(a, i)
            :   Buffer.alloc(line.length, line.subarray(0, image.size)),
            image.size,
            j < b1 ? skip[j] : undefined,
        )
        if (span) sum += span[1] - span[0]
    }
    return sum
}

function widen(
    [top, bottom]: [number, number],
    boxes: readonly [number, number][],
    tallest: number,
    slack: number,
): [number, number] {
    for (let grown = true; grown;) {
        grown = false
        for (const [from, to] of boxes) {
            if (to - from > tallest) continue
            if (from + slack < top && top < to - slack) {
                top = from
                grown = true
            }
            if (from + slack < bottom && bottom < to - slack) {
                bottom = to
                grown = true
            }
        }
    }
    return [top, bottom]
}

// The row of the other picture facing a cut in this one; a cut inside a change goes to its far edge.
function facing(
    hunks: Hunk[],
    cut: number,
    from: 'a' | 'b',
    end: boolean,
): number {
    const to = from === 'a' ? 'b' : 'a'
    let shift = 0
    for (const hunk of hunks) {
        const [start, stop] = [hunk[`${from}0`], hunk[`${from}1`]]
        // A cut where a change starts is before it, unless nothing of it is on this side.
        if (cut < start || (cut === start && (!end || start < stop))) break
        if (cut < stop || (cut === stop && start === stop))
            return end ? hunk[`${to}1`] : hunk[`${to}0`]
        shift = hunk[`${to}1`] - stop
    }
    return cut + shift
}

export function bandOf(before: Shot, after: Shot, scale = 1): Band | null {
    const [a, b] = [decode(before.picture), decode(after.picture)]
    if (!a || !b || a.width !== b.width || a.size !== b.size) return null
    const skip = moving(b, after.twin ? decode(after.twin) : null)
    const found = hunksOf(
        a.height,
        b.height,
        rowsOf(a, b, skip),
        Math.ceil(MOST_OF_PAGE * (a.height + b.height)),
    )
    if (!found) return null
    const places: (Hunk & { weight: number })[] = []
    let changed = 0
    for (const hunk of found) {
        const weight = weightOf(a, b, hunk, skip)
        if (!weight) continue
        changed += hunk.a1 - hunk.a0 + (hunk.b1 - hunk.b0)
        const last = places.at(-1)
        if (last && hunk.b0 - last.b1 <= NEAR * scale) {
            last.a1 = hunk.a1
            last.b1 = hunk.b1
            last.weight += weight
        } else places.push({ ...hunk, weight })
    }
    if (changed > MOST_OF_PAGE * (a.height + b.height)) return null
    const [main] = places.toSorted((x, y) => y.weight - x.weight)
    if (!main) return null
    const scaled = (shot: Shot): [number, number][] =>
        shot.boxes.map(([top, bottom]) => [top * scale, bottom * scale])
    const [boxesA, boxesB] = [scaled(before), scaled(after)]
    // Something added or taken away shows nothing on one side: its surroundings come along.
    const thin = Math.min(main.a1 - main.a0, main.b1 - main.b0) < NEAR * scale
    const around = thin ? NEAR * scale : 0
    let was: [number, number] = [main.a0 - around, main.a1 + around]
    let is: [number, number] = [main.b0 - around, main.b1 + around]
    // Each side takes what the other's blocks took in, until both cut the same edges.
    for (let turn = 0; turn < 4; turn++) {
        is = widen(is, boxesB, BLOCK * scale, ROUNDED * scale)
        was = widen(
            [
                Math.min(was[0], facing(found, is[0], 'b', false)),
                Math.max(was[1], facing(found, is[1], 'b', true)),
            ],
            boxesA,
            BLOCK * scale,
            ROUNDED * scale,
        )
        is = [
            Math.min(is[0], facing(found, was[0], 'a', false)),
            Math.max(is[1], facing(found, was[1], 'a', true)),
        ]
    }
    const side = (image: Image, [top, bottom]: [number, number]): Side => ({
        width: image.width,
        height: image.height,
        top: Math.max(0, top),
        bottom: Math.min(image.height, bottom),
    })
    const band = { before: side(a, was), after: side(b, is) }
    return (
            Object.values(band).some(
                ({ top, bottom }) => bottom - top > PIECE * scale,
            )
        ) ?
            null
        :   band
}
