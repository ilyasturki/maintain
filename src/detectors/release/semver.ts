import { compareVersions as compareSemver } from '../../core/semver.ts'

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

export function compareVersions(a: Version, b: Version): number {
    return compareSemver(normalized(a), normalized(b))
}

export function normalized(version: Version): string {
    return `${version.major}.${version.minor}.${version.patch}${version.pre ? `-${version.pre}` : ''}`
}
