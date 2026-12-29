import { compareVersions } from '../../core/semver.ts'

export type UpdateClass = 'patch' | 'minor' | 'major'

export type PackageChange = {
    name: string
    from: string | null
    to: string | null
    class: UpdateClass
    files?: string[]
}

export type Versions = Map<string, string[]>

const SEMVER = /(\d+)\.(\d+)(?:\.(\d+))?/

export const MANIFESTS = new Set([
    'package.json',
    'Cargo.toml',
    'pyproject.toml',
    'go.mod',
])

export const LOCKFILES = new Set([
    'package-lock.json',
    'npm-shrinkwrap.json',
    'yarn.lock',
    'pnpm-lock.yaml',
    'bun.lock',
    'bun.lockb',
    'deno.lock',
    'Cargo.lock',
    'go.sum',
    'poetry.lock',
    'uv.lock',
    'Pipfile.lock',
    'composer.lock',
    'Gemfile.lock',
    'flake.lock',
])

export const READABLE = new Set([
    'package.json',
    'package-lock.json',
    'npm-shrinkwrap.json',
    'yarn.lock',
    'pnpm-lock.yaml',
    'bun.lock',
    'Cargo.lock',
    'Cargo.toml',
    'go.mod',
    'poetry.lock',
    'uv.lock',
    'flake.lock',
])

export function baseName(path: string): string {
    return path.split('/').pop() ?? path
}

export function isRequirements(path: string): boolean {
    return /^requirements[\w.-]*\.txt$/.test(baseName(path))
}

export function isDependencyFile(path: string): boolean {
    const name = baseName(path)
    return MANIFESTS.has(name) || LOCKFILES.has(name) || isRequirements(path)
}

function parts(version: string): [number, number, number] | null {
    const match = SEMVER.exec(version)
    if (!match) return null
    return [Number(match[1]), Number(match[2]), Number(match[3] ?? 0)]
}

export const compare = compareVersions

export function classify(from: string | null, to: string | null): UpdateClass {
    if (from === null || to === null) return 'major'
    const a = parts(from)
    const b = parts(to)
    if (!a || !b) return 'major'
    if (compare(from, to) > 0) return 'major'
    if (a[0] !== b[0]) return 'major'
    if (a[0] === 0) return a[1] === b[1] ? 'patch' : 'major'
    if (a[1] !== b[1]) return 'minor'
    return 'patch'
}

function add(map: Versions, name: string, version: string): void {
    const list = map.get(name) ?? []
    if (!list.includes(version)) list.push(version)
    map.set(name, list)
}

function packageJson(text: string): Versions {
    const out: Versions = new Map()
    const json = JSON.parse(text) as Record<string, unknown>
    for (const key of [
        'dependencies',
        'devDependencies',
        'peerDependencies',
        'optionalDependencies',
    ]) {
        const table = json[key]
        if (typeof table !== 'object' || table === null) continue
        for (const [name, range] of Object.entries(table))
            if (typeof range === 'string') add(out, name, range)
    }
    return out
}

function nameFromModulePath(path: string): string {
    const index = path.lastIndexOf('node_modules/')
    return index === -1 ? path : path.slice(index + 'node_modules/'.length)
}

function packageLock(text: string): Versions {
    const out: Versions = new Map()
    const json = JSON.parse(text) as {
        packages?: Record<string, { version?: string }>
        dependencies?: Record<string, unknown>
    }
    if (json.packages)
        for (const [path, entry] of Object.entries(json.packages)) {
            if (path === '' || !entry.version) continue
            add(out, nameFromModulePath(path), entry.version)
        }
    else {
        const walk = (deps: Record<string, unknown> | undefined): void => {
            for (const [name, raw] of Object.entries(deps ?? {})) {
                const entry = raw as {
                    version?: string
                    dependencies?: Record<string, unknown>
                }
                if (entry.version) add(out, name, entry.version)
                walk(entry.dependencies)
            }
        }
        walk(json.dependencies)
    }
    return out
}

function bunLock(text: string): Versions {
    const out: Versions = new Map()
    const json = JSON.parse(text.replace(/,(\s*[}\]])/g, '$1')) as {
        packages?: Record<string, unknown[]>
    }
    for (const [key, entry] of Object.entries(json.packages ?? {})) {
        const spec = entry[0]
        if (typeof spec !== 'string') continue
        const at = spec.lastIndexOf('@')
        if (at <= 0) continue
        add(out, key.split('/node_modules/').pop() ?? key, spec.slice(at + 1))
    }
    return out
}

function yarnLock(text: string): Versions {
    const out: Versions = new Map()
    let names: string[] = []
    for (const line of text.split('\n')) {
        if (/^\S.*:$/.test(line) && !line.startsWith('#')) {
            names = line
                .slice(0, -1)
                .split(',')
                .map((spec) => spec.trim().replace(/^"|"$/g, ''))
                .map((spec) => spec.slice(0, spec.lastIndexOf('@')))
            continue
        }
        const version = /^\s+version:?\s+"?([^"\s]+)"?/.exec(line)?.[1]
        if (version) {
            for (const name of names) if (name) add(out, name, version)
            names = []
        }
    }
    return out
}

function pnpmLock(text: string): Versions | null {
    const out: Versions = new Map()
    let inPackages = false
    for (const line of text.split('\n')) {
        if (/^\S/.test(line)) inPackages = line.startsWith('packages:')
        if (!inPackages) continue
        // Before pnpm 8 a slash comes before the version, not an @.
        if (/^ {2}['"]?\/(?:@[^/]+\/)?[^/@]+\//.test(line)) return null
        const match =
            /^ {2}['"]?\/?(@?[^@'"\s/]+(?:\/[^@'"\s]+)?)@([^:'"\s(]+)/.exec(
                line,
            )
        if (match) add(out, match[1] as string, match[2] as string)
    }
    return out
}

function tomlPackages(text: string): Versions {
    const out: Versions = new Map()
    for (const block of text.split(/^\[\[package\]\]\s*$/m).slice(1)) {
        const name = /^name\s*=\s*"([^"]+)"/m.exec(block)?.[1]
        const version = /^version\s*=\s*"([^"]+)"/m.exec(block)?.[1]
        if (name && version) add(out, name, version)
    }
    return out
}

function cargoToml(text: string): Versions {
    const out: Versions = new Map()
    const toml = Bun.TOML.parse(text) as Record<string, unknown>
    const tables: unknown[] = [
        toml.dependencies,
        toml['dev-dependencies'],
        toml['build-dependencies'],
    ]
    for (const table of tables) {
        if (typeof table !== 'object' || table === null) continue
        for (const [name, entry] of Object.entries(table)) {
            const version =
                typeof entry === 'string' ? entry : (
                    (entry as { version?: unknown })?.version
                )
            if (typeof version === 'string') add(out, name, version)
        }
    }
    return out
}

function goMod(text: string): Versions {
    const out: Versions = new Map()
    for (const line of text.split('\n')) {
        const match = /^\s*(?:require\s+)?([\w.~/-]+\.[\w.~/-]+)\s+v(\S+)/.exec(
            line,
        )
        if (match) add(out, match[1] as string, match[2] as string)
    }
    return out
}

function requirements(text: string): Versions {
    const out: Versions = new Map()
    for (const line of text.split('\n')) {
        const match = /^\s*([A-Za-z0-9_.-]+)\s*(?:==|~=|>=)\s*([\w.]+)/.exec(
            line,
        )
        if (match) add(out, match[1] as string, match[2] as string)
    }
    return out
}

function flakeLock(text: string): Versions {
    const out: Versions = new Map()
    const json = JSON.parse(text) as {
        nodes?: Record<string, { locked?: { rev?: string; narHash?: string } }>
    }
    for (const [name, node] of Object.entries(json.nodes ?? {}))
        if (node.locked?.rev ?? node.locked?.narHash)
            add(out, `flake input ${name}`, node.locked?.rev ?? '')
    return out
}

export function readVersions(path: string, text: string): Versions | null {
    const name = baseName(path)
    try {
        if (name === 'package.json') return packageJson(text)
        if (name === 'package-lock.json' || name === 'npm-shrinkwrap.json')
            return packageLock(text)
        if (name === 'bun.lock') return bunLock(text)
        if (name === 'yarn.lock') return yarnLock(text)
        if (name === 'pnpm-lock.yaml') return pnpmLock(text)
        if (
            name === 'Cargo.lock'
            || name === 'poetry.lock'
            || name === 'uv.lock'
        )
            return tomlPackages(text)
        if (name === 'Cargo.toml') return cargoToml(text)
        if (name === 'go.mod') return goMod(text)
        if (isRequirements(path)) return requirements(text)
        if (name === 'flake.lock') return flakeLock(text)
    } catch {
        return null
    }
    return null
}

const top = (list: string[]): string =>
    list.reduce((best, version) =>
        compare(version, best) > 0 ? version : best,
    )

export function diffVersions(
    before: Versions,
    after: Versions,
    isManifest: boolean,
): PackageChange[] {
    const out: PackageChange[] = []
    for (const name of new Set([...before.keys(), ...after.keys()])) {
        const old = before.get(name) ?? []
        const now = after.get(name) ?? []
        const gone = old.filter((v) => !now.includes(v))
        const came = now.filter((v) => !old.includes(v))
        if (gone.length === 0 && came.length === 0) continue
        const from = gone.length > 0 ? top(gone) : null
        const to = came.length > 0 ? top(came) : null
        const change: PackageChange = {
            name,
            from,
            to,
            class: classify(from, to),
        }
        if ((from === null || to === null) && !isManifest)
            change.class = 'patch'
        if (name.startsWith('flake input ')) change.class = 'patch'
        out.push(change)
    }
    return out.toSorted((a, b) => a.name.localeCompare(b.name))
}

const ONE_VERSION = /^[\^~=v]*\d[\w.+-]*$/

// What an app had in one version and would now have in an older one.
export function wentBack(
    before: Versions,
    after: Versions,
): { name: string; from: string; to: string }[] {
    return [...before].flatMap(([name, [from, ...others]]) => {
        const now = after.get(name) ?? []
        if (
            from === undefined
            || others.length > 0
            || now.length === 0
            || name.startsWith('flake input ')
            || ![from, ...now].every((version) => ONE_VERSION.test(version))
        )
            return []
        const to = top(now)
        return compare(to, from) < 0 ? [{ name, from, to }] : []
    })
}

export function worst(changes: PackageChange[]): UpdateClass | null {
    if (changes.length === 0) return null
    if (changes.some((c) => c.class === 'major')) return 'major'
    if (changes.some((c) => c.class === 'minor')) return 'minor'
    return 'patch'
}
