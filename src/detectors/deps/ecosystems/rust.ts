import { usable } from '../../../core/names.ts'
import { join } from 'node:path'
import { dirOf, filesNamed, inRepo, nearestFile } from '../files.ts'
import { mapPool, type Collector, type Entry, type Pkg } from '../types.ts'
import { compareVersions, parseVersion, satisfiesCargo } from '../version.ts'

const CRATES = 'https://crates.io/api/v1/crates/'
const FETCH_LIMIT = 4
const USER_AGENT = 'maintain (dependency watcher)'

type Table = Record<string, unknown>
const isTable = (value: unknown): value is Table =>
    typeof value === 'object' && value !== null && !Array.isArray(value)

type Declared = { name: string; requirement: string; group: string }

function declaredIn(table: unknown, group: string): Declared[] {
    if (!isTable(table)) return []
    const out: Declared[] = []
    for (const [key, value] of Object.entries(table)) {
        if (typeof value === 'string')
            out.push({ name: key, requirement: value, group })
        else if (
            isTable(value)
            && typeof value.version === 'string'
            && value.path === undefined
            && value.git === undefined
        )
            out.push({
                name: typeof value.package === 'string' ? value.package : key,
                requirement: value.version,
                group,
            })
    }
    return out
}

export function declaredCrates(manifest: Table): Declared[] {
    const out = [
        ...declaredIn(manifest.dependencies, 'dependencies'),
        ...declaredIn(manifest['dev-dependencies'], 'dev-dependencies'),
        ...declaredIn(manifest['build-dependencies'], 'build-dependencies'),
    ]
    if (isTable(manifest.workspace))
        out.push(
            ...declaredIn(
                manifest.workspace.dependencies,
                'workspace.dependencies',
            ),
        )
    return out
}

function lockedVersions(text: string): Map<string, string[]> {
    const lock = Bun.TOML.parse(text) as Table
    const packages = Array.isArray(lock.package) ? lock.package : []
    const out = new Map<string, string[]>()
    for (const entry of packages) {
        if (!isTable(entry) || typeof entry.name !== 'string') continue
        if (
            typeof entry.version !== 'string'
            || typeof entry.source !== 'string'
        )
            continue
        out.set(entry.name, [...(out.get(entry.name) ?? []), entry.version])
    }
    return out
}

type CratesResponse = {
    versions?: { num: string; created_at: string; yanked: boolean }[]
    crate?: { max_stable_version?: string }
}

export const collectRust: Collector = async (app, ctx, files) => {
    const fileSet = new Set(files)
    const manifests = []
    for (const path of filesNamed(files, 'Cargo.toml')) {
        const text = await ctx.readFile(join(app.path, path))
        if (text === null) continue
        let manifest: Table
        try {
            manifest = Bun.TOML.parse(text) as Table
        } catch (error) {
            throw new Error(
                `${path} is not valid TOML: ${(error as Error).message}`,
                { cause: error },
            )
        }
        const lockPath = nearestFile(fileSet, dirOf(path), ['Cargo.lock'])
        const lockText =
            lockPath ? await ctx.readFile(join(app.path, lockPath)) : null
        const locked =
            lockText ? lockedVersions(lockText) : new Map<string, string[]>()
        const declared = declaredCrates(manifest)
        const fetched = await mapPool(declared, FETCH_LIMIT, async (dep) => {
            const versions = locked.get(dep.name) ?? []
            const current = versions
                .filter((version) => satisfiesCargo(version, dep.requirement))
                .toSorted(compareVersions)
                .at(-1)
            if (!current) return null
            const response = await ctx.fetch(`${CRATES}${dep.name}`, {
                headers: { 'user-agent': USER_AGENT },
            })
            if (response.status === 404) return null
            if (!response.ok)
                throw new Error(
                    `crates.io answered ${response.status} for ${dep.name}`,
                )
            const body = (await response.json()) as CratesResponse
            const releases = (body.versions ?? [])
                .filter(
                    (version) => !version.yanked && parseVersion(version.num),
                )
                .map((version) => ({
                    version: version.num,
                    releasedAt: version.created_at,
                }))
            const pkg: Pkg = {
                name: dep.name,
                current,
                group: dep.group,
                range: dep.requirement,
                inRange: (version) => satisfiesCargo(version, dep.requirement),
                releases,
                latest: body.crate?.max_stable_version ?? current,
            }
            return pkg
        })
        const dir = dirOf(path)
        manifests.push({
            path,
            ecosystem: 'rust' as const,
            packages: fetched.filter((pkg): pkg is Pkg => pkg !== null),
            recipe: (entries: Entry[]) => ({
                commands: usable(entries).map((entry) =>
                    entry.inRange ?
                        [
                            'cargo',
                            'update',
                            '--package',
                            `${entry.name}@${entry.current}`,
                            '--precise',
                            entry.target,
                        ]
                    :   [
                            'cargo',
                            'add',
                            ...(entry.group === 'dev-dependencies' ?
                                ['--dev']
                            :   []),
                            ...(entry.group === 'build-dependencies' ?
                                ['--build']
                            :   []),
                            `${entry.name}@${entry.target}`,
                        ],
                ),
                network: true,
                allowedPaths: [
                    inRepo(dir, 'Cargo.toml'),
                    lockPath ?? inRepo(dir, 'Cargo.lock'),
                ],
            }),
        })
    }
    return manifests
}
