import { usable } from '../../../core/names.ts'
import { join } from 'node:path'
import { dirOf, filesNamed, inRepo, nearestFile } from '../files.ts'
import { mapPool, type Collector, type Entry, type Pkg } from '../types.ts'
import { parseVersion, satisfiesPython } from '../version.ts'

const PYPI = 'https://pypi.org/pypi/'
const FETCH_LIMIT = 8

type Table = Record<string, unknown>
const isTable = (value: unknown): value is Table =>
    typeof value === 'object' && value !== null && !Array.isArray(value)

export const normalizeName = (name: string): string =>
    name.toLowerCase().replace(/[-_.]+/g, '-')

export function parseRequirement(
    line: string,
): { name: string; specifier: string } | null {
    const match =
        /^\s*([A-Za-z0-9][A-Za-z0-9._-]*)\s*(?:\[[^\]]*\])?\s*([^;@]*?)\s*(?:;.*)?$/.exec(
            line,
        )
    if (!match) return null
    return { name: match[1]!, specifier: match[2]!.replace(/[()\s]/g, '') }
}

export function declaredRequirements(
    pyproject: Table,
): { name: string; specifier: string; group: string }[] {
    const out: { name: string; specifier: string; group: string }[] = []
    const add = (list: unknown, group: string): void => {
        if (!Array.isArray(list)) return
        for (const item of list) {
            if (typeof item !== 'string') continue
            const parsed = parseRequirement(item)
            if (parsed) out.push({ ...parsed, group })
        }
    }
    const project = isTable(pyproject.project) ? pyproject.project : {}
    add(project.dependencies, 'dependencies')
    if (isTable(project['optional-dependencies']))
        for (const [group, list] of Object.entries(
            project['optional-dependencies'],
        ))
            add(list, `optional:${group}`)
    if (isTable(pyproject['dependency-groups']))
        for (const [group, list] of Object.entries(
            pyproject['dependency-groups'],
        ))
            add(list, `group:${group}`)
    return out
}

export function hasPythonDependencies(pyproject: Table): boolean {
    return declaredRequirements(pyproject).length > 0
}

type PypiResponse = {
    info?: { version?: string }
    releases?: Record<
        string,
        { upload_time_iso_8601?: string; yanked?: boolean }[]
    >
}

function lockedVersions(text: string): Map<string, string> {
    const lock = Bun.TOML.parse(text) as Table
    const out = new Map<string, string>()
    for (const entry of Array.isArray(lock.package) ? lock.package : [])
        if (
            isTable(entry)
            && typeof entry.name === 'string'
            && typeof entry.version === 'string'
        )
            out.set(normalizeName(entry.name), entry.version)
    return out
}

export const collectPython: Collector = async (app, ctx, files) => {
    const fileSet = new Set(files)
    const manifests = []
    for (const path of filesNamed(files, 'pyproject.toml')) {
        const text = await ctx.readFile(join(app.path, path))
        if (text === null) continue
        let pyproject: Table
        try {
            pyproject = Bun.TOML.parse(text) as Table
        } catch (error) {
            throw new Error(
                `${path} is not valid TOML: ${(error as Error).message}`,
                { cause: error },
            )
        }
        const lockPath = nearestFile(fileSet, dirOf(path), ['uv.lock'])
        if (!lockPath) continue
        const lockText = await ctx.readFile(join(app.path, lockPath))
        const locked =
            lockText ? lockedVersions(lockText) : new Map<string, string>()
        const declared = declaredRequirements(pyproject)
        const fetched = await mapPool(declared, FETCH_LIMIT, async (dep) => {
            const current = locked.get(normalizeName(dep.name))
            if (!current || !parseVersion(current)) return null
            const response = await ctx.fetch(
                `${PYPI}${normalizeName(dep.name)}/json`,
            )
            if (response.status === 404) return null
            if (!response.ok)
                throw new Error(
                    `PyPI answered ${response.status} for ${dep.name}`,
                )
            const body = (await response.json()) as PypiResponse
            const releases = Object.entries(body.releases ?? {})
                .filter(
                    ([version, uploads]) =>
                        parseVersion(version)
                        && uploads.length > 0
                        && uploads.every((upload) => !upload.yanked),
                )
                .map(([version, uploads]) => ({
                    version,
                    releasedAt:
                        uploads
                            .map((upload) => upload.upload_time_iso_8601 ?? '')
                            .filter(Boolean)
                            .toSorted()[0] ?? null,
                }))
            const pkg: Pkg = {
                name: dep.name,
                current,
                group: dep.group,
                range: dep.specifier,
                inRange: (version) => satisfiesPython(version, dep.specifier),
                releases,
                latest: body.info?.version ?? current,
            }
            return pkg
        })
        const dir = dirOf(path)
        manifests.push({
            path,
            ecosystem: 'python' as const,
            packages: fetched.filter((pkg): pkg is Pkg => pkg !== null),
            recipe: (entries: Entry[]) => ({
                commands: usable(entries).map((entry) =>
                    entry.inRange ?
                        [
                            'uv',
                            'lock',
                            '--upgrade-package',
                            `${entry.name}==${entry.target}`,
                        ]
                    :   ['uv', 'add', `${entry.name}>=${entry.target}`],
                ),
                network: true,
                allowedPaths: [inRepo(dir, 'pyproject.toml'), lockPath],
            }),
        })
    }
    return manifests
}
