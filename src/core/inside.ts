import { existsSync, realpathSync } from 'node:fs'
import { dirname, join, sep } from 'node:path'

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
