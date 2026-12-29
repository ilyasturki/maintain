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
    const wide = width * 3
    const rows = Buffer.alloc((wide + 1) * height)
    let above = Buffer.alloc(wide)
    for (let y = 0; y < height; y++) {
        const plain = Buffer.alloc(wide, 0xff)
        for (const shape of shapes)
            if (y >= shape.y && y < shape.y + shape.height)
                plain.fill(
                    Buffer.from(shape.color),
                    shape.x * 3,
                    (shape.x + shape.width) * 3,
                )
        // Each row takes the next of the five filters, as a browser's own pictures do.
        const filter = y % 5
        const from = y * (wide + 1)
        rows[from] = filter
        for (let x = 0; x < wide; x++) {
            const left = x >= 3 ? (plain[x - 3] as number) : 0
            const up = above[x] as number
            const corner = x >= 3 ? (above[x - 3] as number) : 0
            let guess = 0
            if (filter === 1) guess = left
            else if (filter === 2) guess = up
            else if (filter === 3) guess = (left + up) >> 1
            else if (filter === 4) {
                const toLeft = Math.abs(up - corner)
                const toUp = Math.abs(left - corner)
                const toCorner = Math.abs(left + up - 2 * corner)
                guess =
                    toLeft <= toUp && toLeft <= toCorner ? left
                    : toUp <= toCorner ? up
                    : corner
            }
            rows[from + 1 + x] = (plain[x] as number) - guess
        }
        above = plain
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
