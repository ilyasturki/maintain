import type { Db } from '../core/db.ts'
import { DAY_MS } from '../core/settings.ts'
import { REVIEW_KINDS, type ReviewKind } from './types.ts'

const RETRY_MS = DAY_MS
const STALE_RUN_MS = 2 * 60 * 60 * 1000

export type KindSchedule = {
    kind: ReviewKind
    lastRun: string | null
    nextRun: string
    due: boolean
    detail: string
}

export function kindSchedule(
    db: Db,
    appId: string,
    kind: ReviewKind,
    now: Date,
    intervalMs: number,
): KindSchedule {
    const last = db
        .query<{ startedAt: string; status: string }, [string, string]>(
            `SELECT started_at AS startedAt, status FROM reviews
             WHERE app_id = ? AND kind = ? AND status IN ('ok', 'failed', 'running')
             ORDER BY id DESC LIMIT 1`,
        )
        .get(appId, kind)
    if (!last)
        return {
            kind,
            lastRun: null,
            nextRun: now.toISOString(),
            due: true,
            detail: 'never reviewed',
        }
    const started = Date.parse(last.startedAt)
    const wait =
        last.status === 'ok' ? intervalMs
        : last.status === 'running' ? STALE_RUN_MS
        : Math.min(RETRY_MS, intervalMs)
    const next = started + wait
    return {
        kind,
        lastRun: last.startedAt,
        nextRun: new Date(next).toISOString(),
        due: next <= now.getTime(),
        detail:
            last.status === 'failed' ? 'the last review failed, retried daily'
            : last.status === 'running' ? 'a review is running or died'
            : `every ${Math.round(intervalMs / DAY_MS)} days`,
    }
}

export function appSchedule(
    db: Db,
    appId: string,
    now: Date,
    intervalMs: number,
): KindSchedule[] {
    return REVIEW_KINDS.map((kind) =>
        kindSchedule(db, appId, kind, now, intervalMs),
    )
}
