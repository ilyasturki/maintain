import { existsSync, realpathSync } from 'node:fs'
import { dirname, join, sep } from 'node:path'
import type { Ctx } from './ctx.ts'

export function isRepoPath(file: string): boolean {
    if (file === '' || file.startsWith('/') || file.startsWith('~'))
        return false
    if (/[\0\\]/.test(file) || /^[a-zA-Z]:/.test(file)) return false
    return !file.split('/').some((part) => part === '..' || part === '')
}

export function resolveInside(root: string, file: string): string | null {
    if (!isRepoPath(file)) return null
    const base = realpathSync(root)
    const target = join(base, file)
    let probe = target
    while (!existsSync(probe)) probe = dirname(probe)
    const real = realpathSync(probe)
    return real === base || real.startsWith(base + sep) ? target : null
}

const kept = new WeakMap<Ctx, Map<string, Ctx>>()

// A link that a change brought in can lead to any file of the owner: what it leads to is not a file of the app.
export function keepInside(ctx: Ctx, root: string): Ctx {
    const known = kept.get(ctx) ?? new Map<string, Ctx>()
    kept.set(ctx, known)
    const again = known.get(root)
    if (again) return again
    const inApp: Ctx = {
        ...ctx,
        async readFile(path) {
            if (path.startsWith(`${root}/`) && existsSync(path)) {
                const real = realpathSync(path)
                if (!real.startsWith(realpathSync(root) + sep)) return null
            }
            return await ctx.readFile(path)
        },
    }
    known.set(root, inApp)
    return inApp
}
