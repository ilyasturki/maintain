import { join } from 'node:path'
import type { Ctx } from '../../core/ctx.ts'
import type { Recipe } from '../../core/recipe.ts'
import { dirOf, inRepo } from './files.ts'
import { NPM_LOCKFILES, type PackageManager } from './npm-lock.ts'

const DECLARED = /^(bun|npm|pnpm|yarn)(?:@|$)/

// The tool the app names wins over what its files or stacks suggest.
export async function packageTool<Fallback extends PackageManager | null>(
    ctx: Ctx,
    root: string,
    dir: string,
    fallback: Fallback,
): Promise<PackageManager | Fallback> {
    for (let at = dir; ; at = dirOf(at)) {
        const text = await ctx.readFile(join(root, at, 'package.json'))
        try {
            const named = (JSON.parse(text ?? '{}') as Record<string, unknown>)
                ?.packageManager
            const tool =
                typeof named === 'string' ? DECLARED.exec(named)?.[1] : null
            if (tool) return tool as PackageManager
        } catch {
            // A manifest that is not JSON names no tool; whoever needs it reports that.
        }
        if (at === '') return fallback
    }
}

// Planned without the lockfile now there: running it would write another one.
export async function plannedBeforeLockfile(
    ctx: Ctx,
    root: string,
    recipe: Recipe,
): Promise<boolean> {
    if (!['bun', 'npm', 'pnpm'].includes(recipe.commands[0]?.[0] ?? ''))
        return false
    const manifest = recipe.allowedPaths.find((path) =>
        path.endsWith('package.json'),
    )
    if (manifest === undefined) return false
    for (let at = dirOf(manifest); ; at = dirOf(at)) {
        const there: string[] = []
        for (const name of NPM_LOCKFILES)
            if ((await ctx.readFile(join(root, inRepo(at, name)))) !== null)
                there.push(inRepo(at, name))
        if (there.length > 0)
            return !there.some((path) => recipe.allowedPaths.includes(path))
        if (at === '') return false
    }
}
