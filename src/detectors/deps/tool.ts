import { join } from 'node:path'
import type { Ctx } from '../../core/ctx.ts'
import { dirOf } from './files.ts'
import type { PackageManager } from './npm-lock.ts'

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
