import { usable } from '../../../core/names.ts'
import { join } from 'node:path'
import { mapPool, type Collector, type Entry, type Pkg } from '../types.ts'
import { filesNamed, dirOf, nearestFile } from '../files.ts'
import { DEP_SECTIONS, NPM_LOCKFILES, readNpmLock } from '../npm-lock.ts'
import { packageTool } from '../tool.ts'
import { parseVersion } from '../version.ts'

const REGISTRY = 'https://registry.npmjs.org/'
const REGISTRY_SPEC = /^[\^~<>=v\d.*xX|\s-]+$/
const FETCH_LIMIT = 8

type Packument = {
    'dist-tags'?: Record<string, string>
    time?: Record<string, string>
    versions?: Record<string, { deprecated?: string }>
}

export function minimumOf(range: string): string | null {
    const match = /\d+(?:\.\d+){0,2}/.exec(range)
    return match ? (parseVersion(match[0]) ?? []).join('.') : null
}

const isExact = (range: string): boolean => /^v?\d+\.\d+\.\d+$/.test(range)

function addCommand(
    pm: string,
    group: string,
    exact: boolean,
    specs: string[],
): string[] {
    const dev = group === 'devDependencies'
    const optional = group === 'optionalDependencies'
    if (pm === 'npm')
        return [
            'npm',
            'install',
            ...(dev ? ['--save-dev'] : []),
            ...(optional ? ['--save-optional'] : []),
            ...(exact ? ['--save-exact'] : []),
            ...specs,
        ]
    return [
        pm,
        'add',
        ...(dev ? [pm === 'pnpm' ? '-D' : '--dev'] : []),
        ...(optional ? [pm === 'pnpm' ? '-O' : '--optional'] : []),
        ...(exact ? [pm === 'pnpm' ? '--save-exact' : '--exact'] : []),
        ...specs,
    ]
}

export const collectNpm: Collector = async (app, ctx, files) => {
    const fileSet = new Set(files)
    const manifests = []
    for (const path of filesNamed(files, 'package.json')) {
        const text = await ctx.readFile(join(app.path, path))
        if (text === null) continue
        let json: Record<string, unknown>
        try {
            json = JSON.parse(text) as Record<string, unknown>
        } catch (error) {
            throw new Error(
                `${path} is not valid JSON: ${(error as Error).message}`,
                { cause: error },
            )
        }
        // With no lockfile, adding one comes first: two changes writing it would clash.
        if (!nearestFile(fileSet, dirOf(path), NPM_LOCKFILES)) continue
        const declaredTool = await packageTool(ctx, app.path, dirOf(path), null)
        const lock = await readNpmLock(ctx, app, fileSet, path, declaredTool)
        const declared: { name: string; range: string; group: string }[] = []
        for (const group of DEP_SECTIONS) {
            const section = json[group]
            if (typeof section !== 'object' || section === null) continue
            for (const [name, range] of Object.entries(section))
                if (typeof range === 'string' && REGISTRY_SPEC.test(range))
                    declared.push({ name, range, group })
        }
        const fetched = await mapPool(declared, FETCH_LIMIT, async (dep) => {
            const current = lock?.resolved.get(dep.name) ?? minimumOf(dep.range)
            if (!current || !parseVersion(current)) return null
            const url = `${REGISTRY}${dep.name.replace('/', '%2F')}`
            const response = await ctx.fetch(url)
            if (response.status === 404) {
                ctx.log('warn', `${dep.name} is not on the npm registry`)
                return null
            }
            if (!response.ok)
                throw new Error(
                    `npm registry answered ${response.status} for ${dep.name}`,
                )
            const packument = (await response.json()) as Packument
            const releases = Object.keys(packument.versions ?? {})
                .filter(
                    (version) =>
                        parseVersion(version)
                        && !packument.versions?.[version]?.deprecated,
                )
                .map((version) => ({
                    version,
                    releasedAt: packument.time?.[version] ?? null,
                }))
            const pkg: Pkg = {
                name: dep.name,
                current,
                group: dep.group,
                range: dep.range,
                releases,
                latest: packument['dist-tags']?.latest ?? current,
            }
            return pkg
        })
        const packages = fetched.filter((pkg): pkg is Pkg => pkg !== null)
        const lockPath = lock?.file ?? null
        const pm = lock?.pm === 'yarn' || !lock ? 'bun' : lock.pm
        manifests.push({
            path,
            ecosystem: 'npm' as const,
            packages,
            recipe(entries: Entry[]) {
                const groups = new Map<string, Entry[]>()
                for (const entry of usable(entries)) {
                    const exact = entry.range !== null && isExact(entry.range)
                    const key = `${entry.group}|${exact}`
                    groups.set(key, [...(groups.get(key) ?? []), entry])
                }
                const commands = [...groups.entries()]
                    .toSorted()
                    .map(([key, list]) => {
                        const [group, exact] = key.split('|') as [
                            string,
                            string,
                        ]
                        return addCommand(
                            pm,
                            group,
                            exact === 'true',
                            list.map(
                                (entry) => `${entry.name}@${entry.target}`,
                            ),
                        )
                    })
                return {
                    commands,
                    network: true,
                    allowedPaths: [path, ...(lockPath ? [lockPath] : [])],
                }
            },
        })
    }
    return manifests
}
