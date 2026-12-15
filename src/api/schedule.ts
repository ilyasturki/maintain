import { DEFAULT_INTERVAL_MS } from '../core/settings.ts'
import type { Watcher } from '../core/types.ts'

export function nextRun(
    watcher: Watcher,
    lastRun: string | null,
    now: Date,
): string | null {
    if (!lastRun) return null
    const due = new Date(lastRun).getTime() + DEFAULT_INTERVAL_MS[watcher]
    return new Date(Math.max(due, now.getTime())).toISOString()
}
