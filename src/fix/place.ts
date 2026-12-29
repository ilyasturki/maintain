import { type Image, decode } from '../api/png.ts'

// A text, a part or a background of the page, told by numbers standing for what it holds and how it is drawn.
export type Block = {
    // The tags of it and what holds it.
    kind: number
    // Its way down from the top of the page.
    where: number
    says: number
    look: number
    // Something to press or to fill in.
    use?: boolean
    // A picture, a button, a field: anything but plain text.
    part?: boolean
    // Only a background or a border.
    drawn?: boolean
    // Left, top, right and bottom, in the page's own pixels.
    box: [number, number, number, number]
}
export type Layout = {
    // The top and bottom of each block and line of text.
    boxes: [number, number][]
    blocks: Block[]
    // The blocks of the same version loaded again: what differs there moves by itself.
    twin?: Block[]
}
export type Shot = Layout & { picture: Buffer }
export type Shots = { computer?: Shot; phone?: Shot; dark?: Shot }

export type Side = {
    width: number
    height: number
    top: number
    bottom: number
}
export type Band = { before: Side; after: Side }

// Items `a0..a1` of one list stand where items `b0..b1` of the other do.
type Hunk = { a0: number; a1: number; b0: number; b1: number }
// A block in the two versions.
type Kept = { was: Block; is: Block }
// One side alone was taken away or added; it stands before the block of this number in `kept`.
type Changed = Partial<Kept> & { at: number }

const VISIBLE = 8
// Past it, too much differs for any piece of the page to mean something.
const MOST_EDITS = 4000
const MOST_OF_PAGE = 0.5
// In the page's own pixels: a block taller than this holds other blocks, and a piece taller than that no screen shows.
const BLOCK = 480
const BLOCKS = [BLOCK, BLOCK / 2]
const PIECE = 1000
// Changes closer than this are one place.
const NEAR = 32
// Boxes rounded outwards overlap their neighbours by this much, which is not a cut through them.
const ROUNDED = 2
// What stands beside an added block is shown with it, unless it is further than this.
const BESIDE = 240

// Myers: the fewest items taken out and put in. Null past `MOST_EDITS`.
function hunksOf(
    n: number,
    m: number,
    same: (i: number, j: number) => boolean,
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
    const most = Math.min(lx + ly, MOST_EDITS)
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

const alike = (a: Block, b: Block): boolean =>
    a.says === b.says && a.look === b.look

// What is not the same in two loads of one version, by its way down the page.
export function movingOf(shots: Shots | undefined): Set<number> {
    const moving = new Set<number>()
    const loads = Object.values(shots ?? {}).filter(
        (shot) => shot !== undefined,
    )
    for (const { blocks, twin } of loads) {
        if (!twin) continue
        const same = (i: number, j: number) => alike(blocks[i]!, twin[j]!)
        const hunks = hunksOf(blocks.length, twin.length, same)
        for (const { a0, a1, b0, b1 } of hunks ?? [
            { a0: 0, a1: blocks.length, b0: 0, b1: twin.length },
        ])
            for (const { where } of [
                ...blocks.slice(a0, a1),
                ...twin.slice(b0, b1),
            ])
                moving.add(where)
    }
    // Each width is one more load: its words are the same, only their look and its pictures may not be.
    const said = new Map<number, number>()
    for (const { where, says, part, drawn } of loads.flatMap((shot) => [
        ...shot.blocks,
        ...(shot.twin ?? []),
    ])) {
        if (part || drawn) continue
        if ((said.get(where) ?? says) !== says) moving.add(where)
        said.set(where, says)
    }
    return moving
}

type Version = { blocks: Block[]; moving: Set<number> }

// What differs between the two versions, and what stands in both.
function compared(
    a: Version,
    b: Version,
): { changed: Changed[]; kept: Kept[] } | null {
    const same = (i: number, j: number): boolean => {
        const [was, is] = [a.blocks[i]!, b.blocks[j]!]
        const [one, other] = [a.moving.has(was.where), b.moving.has(is.where)]
        if (one && other) return was.kind === is.kind
        return one || other ? was.where === is.where : alike(was, is)
    }
    const hunks = hunksOf(a.blocks.length, b.blocks.length, same)
    if (!hunks) return null
    const changed: Changed[] = []
    const kept: Kept[] = []
    let [i, j] = [0, 0]
    for (const { a0, a1, b0, b1 } of [
        ...hunks,
        {
            a0: a.blocks.length,
            a1: a.blocks.length,
            b0: b.blocks.length,
            b1: b.blocks.length,
        },
    ]) {
        for (; i < a0; i++, j++)
            kept.push({ was: a.blocks[i]!, is: b.blocks[j]! })
        const at = kept.length
        const come: (Block | undefined)[] = b.blocks
            .slice(b0, b1)
            .map((is) => (b.moving.has(is.where) ? undefined : is))
        for (let k = a0; k < a1; k++) {
            const was = a.blocks[k]!
            if (a.moving.has(was.where)) continue
            // The same words drawn otherwise, or else what took its place.
            let to = come.findIndex((is) => is?.says === was.says)
            if (to < 0 && a1 - a0 === b1 - b0) to = k - a0
            changed.push({ was, is: come[to], at })
            come[to] = undefined
        }
        for (const is of come) if (is) changed.push({ is, at })
        i = a1
        j = b1
    }
    return { changed, kept }
}

// Whether the two pages hold the same, past what their pictures reach too.
export const holdsSame = (
    before: Layout,
    after: Layout,
    [movedBefore, movedAfter]: [Set<number>, Set<number>],
): boolean =>
    compared(
        { blocks: before.blocks, moving: movedBefore },
        { blocks: after.blocks, moving: movedAfter },
    )?.changed.length === 0

const tall = ({ box }: Block): number => box[3] - box[1]
const area = (block?: Block): number =>
    block ? tall(block) * (block.box[2] - block.box[0]) : 0

// Whether the pixels of a block are not the same as those `other` of the same size gives for each.
function differs(
    { data, width, height, size }: Image,
    [left, top, right, bottom]: number[],
    other: (x: number, y: number, channel: number) => number | undefined,
): boolean {
    for (let y = Math.max(0, top!); y < Math.min(height, bottom!); y++)
        for (let x = Math.max(0, left!); x < Math.min(width, right!); x++)
            for (let c = 0; c < size; c++) {
                const there = other(x, y, c)
                const here = data[(y * width + x) * size + c] as number
                if (there !== undefined && Math.abs(here - there) > VISIBLE)
                    return true
            }
    return false
}

// Whether a person looking at the two pictures sees the change of this block.
function shows(
    { was, is }: Changed,
    a: Image,
    b: Image,
    scale: number,
): boolean {
    const boxOf = ({ box }: Block) => box.map((edge) => edge * scale)
    // Itself, or its edge against what it stands on, is not one flat colour.
    const drawn = (image: Image, block: Block): boolean => {
        const [left, top, right, bottom] = boxOf(block) as Block['box']
        const first = (top * image.width + left) * image.size
        const edge = ROUNDED * scale
        return differs(
            image,
            [left - edge, top - edge, right + edge, bottom + edge],
            (_x, _y, c) => image.data[first + c],
        )
    }
    const against = (
        image: Image,
        block: Block,
        other: Image,
        [dx, dy]: number[],
    ) =>
        differs(image, boxOf(block), (x, y, c) =>
            y + dy! < other.height ?
                other.data[((y + dy!) * other.width + x + dx!) * other.size + c]
            :   -255,
        )
    if (was && is) {
        const [from, to] = [boxOf(was), boxOf(is)]
        const size = (box: number[], side: number) =>
            box[side + 2]! - box[side]!
        return (
                [0, 1].some(
                    (side) =>
                        Math.abs(size(from, side) - size(to, side)) > scale,
                )
            ) ?
                drawn(a, was) || drawn(b, is)
            :   against(b, is, a, [from[0]! - to[0]!, from[1]! - to[1]!])
    }
    return is ?
            drawn(b, is) && against(b, is, a, [0, 0])
        :   drawn(a, was!) && against(a, was!, b, [0, 0])
}

function widen(
    [top, bottom]: [number, number],
    boxes: readonly [number, number][],
    tallest: number,
): [number, number] {
    for (let grown = true; grown;) {
        grown = false
        for (const [from, to] of boxes) {
            if (to - from > tallest) continue
            if (from + ROUNDED < top && top < to - ROUNDED) {
                top = from
                grown = true
            }
            if (from + ROUNDED < bottom && bottom < to - ROUNDED) {
                bottom = to
                grown = true
            }
        }
    }
    return [top, bottom]
}

// How many rows the blocks take together.
function rowsOf(boxes: Block['box'][]): number {
    let [sum, end] = [0, 0]
    for (const [, top, , bottom] of boxes.toSorted((x, y) => x[1] - y[1])) {
        sum += Math.max(0, bottom - Math.max(top, end))
        end = Math.max(end, bottom)
    }
    return sum
}

type Spot = { all: Changed[]; top: number; bottom: number }

// Changes that stand close together in the new version are one place.
function spotsOf(changed: Changed[], kept: Kept[]): Spot[] {
    const rows = changed.map((one) => {
        // What was taken away is where what stood above it now ends.
        const above = kept[one.at - 1]
        const shift = above ? above.is.box[3] - above.was.box[3] : 0
        const [top, bottom] =
            one.is ?
                [one.is.box[1], one.is.box[3]]
            :   [one.was!.box[1] + shift, one.was!.box[1] + shift]
        return { all: [one], top, bottom }
    })
    const spots: Spot[] = []
    for (const next of rows.toSorted((x, y) => x.top - y.top)) {
        const last = spots.at(-1)
        if (last && next.top - last.bottom <= NEAR) {
            last.all.push(...next.all)
            last.bottom = Math.max(last.bottom, next.bottom)
        } else spots.push(next)
    }
    return spots
}

// What a visitor presses or fills in matters most, then what a block holds, then how much of the page it takes.
function rankOf({ all }: Spot): number[] {
    const largest = ({ was, is }: Changed) => Math.max(area(was), area(is))
    return [
        Number(all.some(({ was, is }) => (is ?? was)!.use)),
        Number(all.some(({ was, is }) => was?.says !== is?.says)),
        all.reduce((sum, one) => sum + largest(one), 0),
    ]
}

function mainOf(spots: Spot[]): Spot | undefined {
    const ranked = spots.map((spot) => ({ spot, rank: rankOf(spot) }))
    ranked.sort(({ rank: x }, { rank: y }) => {
        const at = x.findIndex((value, i) => value !== y[i])
        return at < 0 ? 0 : y[at]! - x[at]!
    })
    return ranked[0]?.spot
}

// Same words and look, but another size or another side of the page.
const reshaped = ({ was, is }: Kept): boolean =>
    Math.abs(was.box[0] - is.box[0]) > ROUNDED
    || Math.abs(was.box[2] - is.box[2]) > ROUNDED
    || Math.abs(tall(was) - tall(is)) > ROUNDED

export function bandOf(
    before: Shot,
    after: Shot,
    [movedBefore, movedAfter]: [Set<number>, Set<number>],
    scale = 1,
): Band | null {
    const [a, b] = [decode(before.picture), decode(after.picture)]
    if (!a || !b || a.width !== b.width || a.size !== b.size) return null
    const compare = (drawn: boolean) => {
        const only = (blocks: Block[], { height }: Image): Block[] =>
            blocks.filter(
                (block) =>
                    Boolean(block.drawn) === drawn
                    && block.box[1] * scale < height,
            )
        return compared(
            { blocks: only(before.blocks, a), moving: movedBefore },
            { blocks: only(after.blocks, b), moving: movedAfter },
        )
    }
    const [held, grounds] = [compare(false), compare(true)]
    if (!held || !grounds) return null
    const elsewhere = ({ was, is }: Changed): boolean =>
        !(was && is)
        && held.changed.some((other) =>
            is ?
                other.was && !other.is && alike(other.was, is)
            :   other.is && !other.was && alike(other.is, was!),
        )
    const seen = (one: Changed): boolean => shows(one, a, b, scale)
    const content = held.changed.filter((one) => !elsewhere(one) && seen(one))
    const painted = grounds.changed.filter(seen)
    let found = [...content, ...painted]
    let [main, kept] =
        content.length > 0 ? [content, held.kept] : [painted, grounds.kept]
    // Where something moves by itself, it may push the rest.
    if (found.length === 0 && movedBefore.size + movedAfter.size === 0) {
        found = main = [
            ...held.changed.filter(elsewhere),
            ...held.kept.flatMap((pair, at) =>
                reshaped(pair) ? [{ ...pair, at }] : [],
            ),
        ]
        kept = held.kept
    }
    const most = (MOST_OF_PAGE * Math.min(a.height, b.height)) / scale
    if (rowsOf(found.map(({ was, is }) => (is ?? was)!.box)) > most) return null
    const spot = mainOf(spotsOf(main, kept))
    if (!spot) return null
    const sides = { was: [] as Block[], is: [] as Block[] }
    for (const { was, is, at } of spot.all) {
        if (was) sides.was.push(was)
        if (is) sides.is.push(is)
        if (was && is) continue
        // Added or taken away, it is on one side only: what stands beside it says where on the other.
        const [side, { box }] =
            was ? ['was' as const, was] : ['is' as const, is!]
        for (const beside of [kept[at - 1], kept[at]]) {
            if (!beside) continue
            const [, top, , bottom] = beside[side].box
            const gap = Math.max(box[1] - bottom, top - box[3])
            if (gap > BESIDE || bottom - top > BLOCK) continue
            sides.was.push(beside.was)
            sides.is.push(beside.is)
        }
    }
    if (sides.was.length === 0 || sides.is.length === 0) return null
    const pieceOf = (blocks: Block[], { boxes }: Shot, tallest: number) => {
        const top = Math.min(...blocks.map(({ box }) => box[1]))
        const bottom = Math.max(...blocks.map(({ box }) => box[3]))
        const around = bottom - top < 3 * NEAR ? NEAR / 2 : 0
        const [from, to] = widen(
            [top - around, bottom + around],
            boxes,
            tallest,
        )
        return { from, to, over: top - from, under: to - bottom }
    }
    const pieces = BLOCKS.map((tallest) => {
        const was = pieceOf(sides.was, before, tallest)
        const is = pieceOf(sides.is, after, tallest)
        const apart = Math.max(
            Math.abs(was.over - is.over),
            Math.abs(was.under - is.under),
        )
        return { was, is, apart: apart > NEAR ? apart : 0 }
    })
    // What fits whole on one side alone would open the two pieces at different places.
    const { was, is } = pieces.reduce((best, piece) =>
        piece.apart < best.apart ? piece : best,
    )
    const side = (
        { width, height }: Image,
        { from, to }: { from: number; to: number },
    ): Side => ({
        width,
        height,
        top: Math.max(0, from * scale),
        bottom: Math.min(height, to * scale),
    })
    const band = { before: side(a, was), after: side(b, is) }
    const fits = Object.values(band).every(
        ({ top, bottom }) => bottom > top && bottom - top <= PIECE * scale,
    )
    return fits ? band : null
}
