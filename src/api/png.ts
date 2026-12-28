import { inflateSync } from 'node:zlib'

export type Image = {
    width: number
    height: number
    size: number
    data: Buffer
}

const SIGNATURE = Buffer.from('89504e470d0a1a0a', 'hex')
const MAX_PIXELS = 20_000_000
const CHANNELS: Record<number, number> = { 0: 1, 2: 3, 4: 2, 6: 4 }

function unfilter(raw: Buffer, height: number, stride: number, size: number) {
    const out = Buffer.alloc(stride * height)
    for (let y = 0; y < height; y++) {
        const from = y * (stride + 1)
        const filter = raw[from] as number
        const row = y * stride
        for (let x = 0; x < stride; x++) {
            const left = x >= size ? (out[row + x - size] as number) : 0
            const up = y > 0 ? (out[row + x - stride] as number) : 0
            const corner =
                x >= size && y > 0 ?
                    (out[row + x - stride - size] as number)
                :   0
            let add = 0
            if (filter === 1) add = left
            else if (filter === 2) add = up
            else if (filter === 3) add = (left + up) >> 1
            else if (filter === 4) {
                const toLeft = Math.abs(up - corner)
                const toUp = Math.abs(left - corner)
                const toCorner = Math.abs(left + up - 2 * corner)
                add =
                    toLeft <= toUp && toLeft <= toCorner ? left
                    : toUp <= toCorner ? up
                    : corner
            }
            out[row + x] = (raw[from + 1 + x] as number) + add
        }
    }
    return out
}

// Only what a browser writes for a screenshot: 8 bits a channel, no palette, not interlaced.
export function decode(bytes: Buffer): Image | null {
    if (!bytes.subarray(0, 8).equals(SIGNATURE)) return null
    try {
        const width = bytes.readUInt32BE(16)
        const height = bytes.readUInt32BE(20)
        const size = CHANNELS[bytes[25] as number]
        const plain = bytes[24] === 8 && bytes[28] === 0
        const pixels = width * height
        if (!size || !plain || !pixels || pixels > MAX_PIXELS) return null
        const parts: Buffer[] = []
        for (let at = 8; at + 8 <= bytes.length;) {
            const length = bytes.readUInt32BE(at)
            if (bytes.toString('latin1', at + 4, at + 8) === 'IDAT')
                parts.push(bytes.subarray(at + 8, at + 8 + length))
            at += length + 12
        }
        const stride = width * size
        const expected = (stride + 1) * height
        const raw = inflateSync(Buffer.concat(parts), {
            maxOutputLength: expected,
        })
        if (raw.length !== expected) return null
        return {
            width,
            height,
            size,
            data: unfilter(raw, height, stride, size),
        }
    } catch {
        return null
    }
}

export type Box = { x: number; y: number; width: number; height: number }

const VISIBLE = 8
export const LINE = 48

// A change inside a line of text is read with the words around it.
function wholeLine(box: Box, { data, width, height, size }: Image): Box {
    if (box.height > LINE || box.y + box.height > height) return box
    const isBlank = (x: number): boolean => {
        for (let y = 1; y < box.height; y++)
            for (let c = 0; c < size; c++) {
                const top = data[(box.y * width + x) * size + c] as number
                const here = data[
                    ((box.y + y) * width + x) * size + c
                ] as number
                if (Math.abs(top - here) > VISIBLE) return false
            }
        return true
    }
    const gap = Math.max(12, box.height)
    const reach = (from: number, by: 1 | -1): number => {
        let last = from
        for (
            let x = from + by;
            x >= 0 && x < width && Math.abs(x - last) <= gap;
            x += by
        )
            if (!isBlank(x)) last = x
        return last
    }
    const left = reach(box.x, -1)
    const right = reach(box.x + box.width - 1, 1)
    return { ...box, x: left, width: right - left + 1 }
}

// The box holding every pixel that changed, what one page has below the other included; `same` when none did, null when the two cannot be compared.
export function changedIn(
    before: Buffer,
    after: Buffer,
): { box: Box; width: number; height: number } | 'same' | null {
    if (before.equals(after)) return 'same'
    const [a, b] = [decode(before), decode(after)]
    if (!a || !b) return null
    if (a.width !== b.width || a.size !== b.size) return null
    const { width, size } = a
    const height = Math.max(a.height, b.height)
    const shared = Math.min(a.height, b.height)
    let [left, top, right, bottom] =
        shared < height ?
            [0, shared, width - 1, height - 1]
        :   [width, height, -1, -1]
    for (let i = 0; i < shared * width * size; i++) {
        const gap = (a.data[i] as number) - (b.data[i] as number)
        if (gap <= VISIBLE && gap >= -VISIBLE) continue
        const pixel = Math.floor(i / size)
        const x = pixel % width
        const y = (pixel - x) / width
        left = Math.min(left, x)
        right = Math.max(right, x)
        top = Math.min(top, y)
        bottom = Math.max(bottom, y)
    }
    if (right < 0) return 'same'
    const box = {
        x: left,
        y: top,
        width: right - left + 1,
        height: bottom - top + 1,
    }
    return { box: wholeLine(box, b), width, height }
}

const SAME_COLOR = 16
const NEARLY_FLAT = 0.001

const FIRST_SCREEN = 800

// The share of the first screen that stands out from its commonest colour; null when it cannot be read.
function drawnShare(bytes: Buffer): number | null {
    const image = decode(bytes)
    if (!image) return null
    const { size, width } = image
    const data = image.data.subarray(0, FIRST_SCREEN * width * size)
    const colors = Math.min(size, 3)
    const at = (i: number): number =>
        colors < 3 ? (data[i] as number) : data.readUIntBE(i, 3)
    const counts = new Map<number, number>()
    for (let i = 0; i < data.length; i += size)
        counts.set(at(i), (counts.get(at(i)) ?? 0) + 1)
    let ground = 0
    for (const [color, count] of counts)
        if (count > (counts.get(ground) ?? 0)) ground = color
    const channels =
        colors < 3 ?
            [ground]
        :   [ground >> 16, (ground >> 8) & 255, ground & 255]
    let apart = 0
    for (let i = 0; i < data.length; i += size)
        if (
            channels.some(
                (value, c) =>
                    Math.abs((data[i + c] as number) - value) > SAME_COLOR,
            )
        )
            apart++
    return (apart * size) / data.length
}

// Whether a page that opened on something drawn is now nearly one flat colour.
export function wentFlat(before: Buffer, after: Buffer): boolean {
    if (before.equals(after)) return false
    const now = drawnShare(after)
    if (now === null || now >= NEARLY_FLAT) return false
    return (drawnShare(before) ?? 0) > Math.max(NEARLY_FLAT, now * 10)
}
