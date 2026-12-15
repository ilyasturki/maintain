import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, test } from 'bun:test'

const DENIED = new Set([
    '5cf2b884dcd837b3941d63b9498e3b393a7f9736833cebadb1b45ba0fff6acb1',
    '4d693138be01d335ed152a710d3bbadc2e8f3b06fa1d792e44f551b7dfa5596f',
    'f4338a3637863d639da7d7530c70825fc1e82cd269b6efe4343378ca6290e3fb',
    'cab88530c58f3f7f333307425807b51c06f665c52f683a4e900458b120a00783',
    '1d19d3cf1744db8376c1b1309950295dae10ad02084f7d550b03f60055a55c53',
    'fb5978df5692234c89040a64f621675ef33d0b29f68722b8b53187c1b976c93b',
    'd2e47bdbce21e5e433fbdd62f0e67db48aef52cd40067d60edf0028dcf40cdc9',
    '90216228f47edbc50bc50a5dd8783f8e48a1249d8fb9834c38e58416a90da3b3',
    'caed4d3301cd7cd9ce4c84d53bcce32ee734f0eb88a016e45ee64f504283e8fc',
])

const root = join(import.meta.dirname, '..')
const SKIP =
    /(^|\/)(node_modules|\.git|dist|ui\/dist|test-results|playwright-report|\.claude)(\/|$)/

const sha = (text: string): string =>
    createHash('sha256').update(text).digest('hex')

function candidates(text: string): Set<string> {
    const found = new Set<string>()
    for (const token of text.toLowerCase().split(/[^a-z0-9_-]+/)) {
        const pieces = token.split(/[-_]+/).filter(Boolean)
        for (let from = 0; from < pieces.length; from++)
            for (let to = from + 1; to <= pieces.length; to++)
                found.add(pieces.slice(from, to).join('-'))
    }
    return found
}

test('the tree names none of the owner’s own accounts or repositories', async () => {
    const hits: string[] = []
    const files = await Array.fromAsync(
        new Bun.Glob('**/*').scan({ cwd: root, dot: true }),
    )
    expect(files.length).toBeGreaterThan(50)
    for (const file of files) {
        if (SKIP.test(file) || /\.(png|ico|woff2?|jpe?g|gif)$/.test(file))
            continue
        const text = readFileSync(join(root, file), 'utf8')
        for (const word of candidates(`${file}\n${text}`))
            if (DENIED.has(sha(word)))
                hits.push(`${file}: ${sha(word).slice(0, 8)}`)
    }
    expect(hits).toEqual([])
})
