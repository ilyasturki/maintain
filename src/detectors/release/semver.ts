export type Version = {
    major: number
    minor: number
    patch: number
    pre: string | null
}

const VERSION_PATTERN = /^v?(\d+)\.(\d+)(?:\.(\d+))?(?:-([0-9A-Za-z.-]+))?$/

export function parseVersion(text: string): Version | null {
    const match = VERSION_PATTERN.exec(text.trim())
    if (!match) return null
    return {
        major: Number(match[1]),
        minor: Number(match[2]),
        patch: Number(match[3] ?? 0),
        pre: match[4] ?? null,
    }
}

function comparePre(a: string | null, b: string | null): number {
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

export function compareVersions(a: Version, b: Version): number {
    return (
        Math.sign(a.major - b.major)
        || Math.sign(a.minor - b.minor)
        || Math.sign(a.patch - b.patch)
        || comparePre(a.pre, b.pre)
    )
}

export function normalized(version: Version): string {
    return `${version.major}.${version.minor}.${version.patch}${version.pre ? `-${version.pre}` : ''}`
}
