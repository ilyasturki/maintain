import { crc32, deflateSync } from 'node:zlib'

export type Color = [number, number, number]
export type Shape = {
    x: number
    y: number
    width: number
    height: number
    color: Color
}

function chunk(type: string, data: Buffer): Buffer {
    const body = Buffer.concat([Buffer.from(type), data])
    const size = Buffer.alloc(4)
    size.writeUInt32BE(data.length)
    const sum = Buffer.alloc(4)
    sum.writeUInt32BE(crc32(body))
    return Buffer.concat([size, body, sum])
}

// A white page with these shapes on it, drawn here so that no picture has to live in the tree.
export function drawn(shapes: Shape[], width = 640, height = 400): Buffer {
    const stride = width * 3 + 1
    const rows = Buffer.alloc(stride * height, 0xff)
    for (const shape of shapes)
        for (let y = shape.y; y < shape.y + shape.height; y++)
            for (let x = shape.x; x < shape.x + shape.width; x++)
                rows.set(shape.color, y * stride + 1 + x * 3)
    // Each row takes the next of the five filters, as a browser's own pictures do.
    const plain = Buffer.from(rows)
    const at = (x: number, y: number): number =>
        x < 0 || y < 0 ? 0 : (plain[y * stride + 1 + x] as number)
    for (let y = 0; y < height; y++) {
        rows[y * stride] = y % 5
        for (let x = 0; x < stride - 1; x++) {
            const [left, up, corner] = [
                at(x - 3, y),
                at(x, y - 1),
                at(x - 3, y - 1),
            ]
            const nearest = [left, up, corner].toSorted(
                (a, b) =>
                    Math.abs(left + up - corner - a)
                    - Math.abs(left + up - corner - b),
            )[0] as number
            const guess = [0, left, up, (left + up) >> 1, nearest][
                y % 5
            ] as number
            rows[y * stride + 1 + x] = at(x, y) - guess
        }
    }
    const head = Buffer.alloc(13)
    head.writeUInt32BE(width, 0)
    head.writeUInt32BE(height, 4)
    head.set([8, 2, 0, 0, 0], 8)
    return Buffer.concat([
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
        chunk('IHDR', head),
        chunk('IDAT', deflateSync(rows)),
        chunk('IEND', Buffer.alloc(0)),
    ])
}
