import { existsSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { discard } from '../core/discard.ts'
import { DAY_MS } from '../core/settings.ts'
import { isLocked } from '../fix/lock.ts'

export const RETAINED_DIRS = ['clones', 'logs', 'runs']

export function cleanOld(
    home: string,
    retentionDays: number,
    now: Date,
): number {
    let removed = 0
    const cutoff = now.getTime() - retentionDays * DAY_MS
    for (const name of RETAINED_DIRS) {
        const dir = join(home, name)
        if (!existsSync(dir)) continue
        for (const entry of readdirSync(dir)) {
            const path = join(dir, entry)
            if (isLocked(join(home, 'work', `${entry}.lock`))) continue
            if (statSync(path).mtimeMs >= cutoff) continue
            discard(path)
            removed++
        }
    }
    return removed
}
