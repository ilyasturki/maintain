export type UpdateClass = 'patch' | 'minor' | 'major'

export function parseVersion(text: string): number[] | null {
    const match = /^v?(\d+(?:\.\d+){0,3})$/.exec(text.trim())
    if (!match) return null
    const parts = match[1]!.split('.').map(Number)
    while (parts.length < 3) parts.push(0)
    return parts
}

export function compareVersions(a: string, b: string): number {
    const left = parseVersion(a) ?? []
    const right = parseVersion(b) ?? []
    for (let i = 0; i < Math.max(left.length, right.length); i++) {
        const diff = (left[i] ?? 0) - (right[i] ?? 0)
        if (diff !== 0) return diff < 0 ? -1 : 1
    }
    return 0
}

export function updateClass(current: string, target: string): UpdateClass {
    const from = parseVersion(current) ?? [0, 0, 0]
    const to = parseVersion(target) ?? [0, 0, 0]
    if (from[0] !== to[0]) return 'major'
    if (from[0] === 0 && from[1] !== to[1]) return 'major'
    if (from[1] !== to[1]) return 'minor'
    return 'patch'
}

export function satisfiesNpm(version: string, range: string): boolean {
    try {
        return Bun.semver.satisfies(version, range)
    } catch {
        return false
    }
}

export function normalizeRange(range: string): string {
    return range.trim().replace(/\s*,\s*/g, ' ')
}

export function satisfiesCargo(version: string, requirement: string): boolean {
    const parts = requirement
        .split(',')
        .map((part) => part.trim())
        .filter(Boolean)
        .map((part) => (/^\d/.test(part) ? `^${part}` : part))
    return satisfiesNpm(version, parts.join(' '))
}

export function satisfiesPython(version: string, specifier: string): boolean {
    const parts = specifier
        .split(',')
        .map((part) => part.trim())
        .filter(Boolean)
    return parts.every((part) => {
        const match = /^(===|==|!=|~=|>=|<=|>|<)\s*([\d.]+)(\.\*)?$/.exec(part)
        if (!match) return false
        const [, op, bound, star] = match
        if (star) {
            const prefix = bound!.split('.').length
            const same =
                (parseVersion(version) ?? []).slice(0, prefix).join('.')
                === bound
            return op === '!=' ? !same : same
        }
        const order = compareVersions(version, bound!)
        switch (op) {
            case '==':
            case '===':
                return order === 0
            case '!=':
                return order !== 0
            case '>=':
                return order >= 0
            case '<=':
                return order <= 0
            case '>':
                return order > 0
            case '<':
                return order < 0
            default: {
                const nums = bound!.split('.')
                const upper = nums.slice(0, -1)
                upper[upper.length - 1] = String(
                    Number(upper[upper.length - 1]) + 1,
                )
                return (
                    order >= 0 && compareVersions(version, upper.join('.')) < 0
                )
            }
        }
    })
}
