import { usable } from '../../../core/names.ts'
import { dirOf, filesNamed, inRepo } from '../files.ts'
import type { Collector, Entry, Pkg } from '../types.ts'
import { parseVersion } from '../version.ts'

type GoModule = {
    Path: string
    Version?: string
    Main?: boolean
    Indirect?: boolean
    Update?: { Version: string; Time?: string }
}

export function parseGoList(output: string): GoModule[] {
    const modules: GoModule[] = []
    let depth = 0
    let start = -1
    let inString = false
    for (let i = 0; i < output.length; i++) {
        const char = output[i]!
        if (inString) {
            if (char === '\\') i++
            else if (char === '"') inString = false
        } else if (char === '"') inString = true
        else if (char === '{') {
            if (depth++ === 0) start = i
        } else if (char === '}' && --depth === 0) {
            modules.push(JSON.parse(output.slice(start, i + 1)) as GoModule)
        }
    }
    return modules
}

export const collectGo: Collector = async (app, ctx, files) => {
    const manifests = []
    for (const path of filesNamed(files, 'go.mod')) {
        const dir = dirOf(path)
        const result = await ctx.exec(
            'go',
            ['list', '-m', '-u', '-json', 'all'],
            {
                cwd: dir === '' ? app.path : `${app.path}/${dir}`,
                env: { GOFLAGS: '-mod=mod' },
                timeoutMs: 120_000,
            },
        )
        if (result.code !== 0)
            throw new Error(
                `go list failed in ${path}: ${result.stderr.trim().split('\n')[0] ?? ''}`,
            )
        const packages: Pkg[] = []
        for (const module of parseGoList(result.stdout)) {
            if (module.Main || module.Indirect || !module.Version) continue
            if (!module.Update || !parseVersion(module.Version)) continue
            if (!parseVersion(module.Update.Version)) continue
            packages.push({
                name: module.Path,
                current: module.Version,
                group: 'require',
                range: null,
                releases: [
                    {
                        version: module.Update.Version,
                        releasedAt: module.Update.Time ?? null,
                    },
                ],
                latest: module.Update.Version,
            })
        }
        manifests.push({
            path,
            ecosystem: 'go' as const,
            packages,
            recipe: (entries: Entry[]) => ({
                commands: [
                    [
                        'go',
                        'get',
                        ...usable(entries).map(
                            (entry) => `${entry.name}@${entry.target}`,
                        ),
                    ],
                    ['go', 'mod', 'tidy'],
                ],
                network: true,
                allowedPaths: [inRepo(dir, 'go.mod'), inRepo(dir, 'go.sum')],
            }),
        })
    }
    return manifests
}
