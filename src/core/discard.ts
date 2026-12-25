import { lstatSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { chmodSync, rmSync } from './disk.ts'

function unlock(dir: string): void {
    if (!lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) return
    chmodSync(dir, 0o700)
    for (const entry of readdirSync(dir, { withFileTypes: true }))
        if (entry.isDirectory()) unlock(join(dir, entry.name))
}

// Nix, and any code of an app, leaves folders that refuse to be emptied.
export function discard(path: string): void {
    try {
        rmSync(path, { recursive: true, force: true })
    } catch {
        unlock(path)
        rmSync(path, { recursive: true, force: true })
    }
}
