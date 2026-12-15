import { WATCHERS, type Watcher } from '../core/types.ts'

const MINUTE = 60_000
const HOUR = 60 * MINUTE

export const WATCHER_INTERVAL_MS: Record<Watcher, number> = {
    ci: 15 * MINUTE,
    security: 6 * HOUR,
    deps: 24 * HOUR,
    hygiene: 24 * HOUR,
    review: 30 * 24 * HOUR,
}

export const ALL_WATCHERS: readonly Watcher[] = WATCHERS

export function nextRun(
    watcher: Watcher,
    lastRun: string | null,
    now: Date,
): string | null {
    if (!lastRun) return null
    const due = new Date(lastRun).getTime() + WATCHER_INTERVAL_MS[watcher]
    return new Date(Math.max(due, now.getTime())).toISOString()
}
