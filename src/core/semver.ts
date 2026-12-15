type Loose = { nums: number[]; pre: string | null }

const RELEASED = /^(final|release|ga)$/i

function loose(text: string): Loose | null {
    const match = /(\d+(?:\.\d+)*)(.*)$/.exec(text.trim().split('+')[0] ?? '')
    if (!match) return null
    const rest = (match[2] as string).replace(/^[-._]+/, '')
    const nums = (match[1] as string).split('.').map(Number)
    const post = /^post\.?(\d*)$/i.exec(rest)
    if (post) {
        nums.push(Number(post[1] || 0) + 1)
        return { nums, pre: null }
    }
    return {
        nums,
        pre:
            rest === '' || RELEASED.test(rest) ?
                null
            :   rest.replace(/([a-z])(\d)/gi, '$1.$2'),
    }
}

export function comparePrerelease(a: string | null, b: string | null): number {
    if (a === b) return 0
    if (a === null) return 1
    if (b === null) return -1
    const left = a.split('.')
    const right = b.split('.')
    for (let i = 0; i < Math.max(left.length, right.length); i++) {
        const x = left[i]
        const y = right[i]
        if (x === undefined) return -1
        if (y === undefined) return 1
        const numeric = /^\d+$/.test(x) && /^\d+$/.test(y)
        if (numeric && Number(x) !== Number(y))
            return Number(x) < Number(y) ? -1 : 1
        if (!numeric && x !== y) return x < y ? -1 : 1
    }
    return 0
}

export function compareVersions(a: string, b: string): number {
    const left = loose(a)
    const right = loose(b)
    if (!left || !right)
        return (
            a === b ? 0
            : a < b ? -1
            : 1
        )
    for (let i = 0; i < Math.max(left.nums.length, right.nums.length); i++) {
        const diff = (left.nums[i] ?? 0) - (right.nums[i] ?? 0)
        if (diff !== 0) return diff < 0 ? -1 : 1
    }
    return comparePrerelease(left.pre, right.pre)
}
