import { join } from 'node:path'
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

// Left to itself, go opens the address a module is named after and runs the owner's git on it.
export const GO_LIST = `copy=$(mktemp -d) || exit 2
trap 'find "$copy" -delete' EXIT
GOPROXY=$(cd "$copy" && GOTOOLCHAIN=local go env GOPROXY | sed -E 's/(^|[,|])direct//g; s/^[,|]+//')
export GOPROXY="\${GOPROXY:-off}"
printf '%s' "$1" > "$copy/go.mod"
cat > "$copy/go.sum"
go list -modfile="$copy/go.mod" -m -u -json all`

export const collectGo: Collector = async (app, ctx, files) => {
    const manifests = []
    for (const path of filesNamed(files, 'go.mod')) {
        const dir = dirOf(path)
        const folder = join(app.path, dir)
        const manifest = await ctx.readFile(join(folder, 'go.mod'))
        if (manifest === null) continue
        const result = await ctx.exec('sh', ['-c', GO_LIST, 'sh', manifest], {
            cwd: folder,
            env: {
                GOFLAGS: '-mod=mod',
                GOVCS: 'public:off,private:git',
                GOWORK: 'off',
            },
            input: (await ctx.readFile(join(folder, 'go.sum'))) ?? '',
            timeoutMs: 120_000,
        })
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
