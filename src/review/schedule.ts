import type { Db } from '../core/db.ts'
import { getMeta, setMeta } from '../core/meta.ts'
import { DAY_MS } from '../core/settings.ts'
import { REVIEW_KINDS, type ReviewKind } from './types.ts'

const RETRY_MS = DAY_MS
export const FIRST_SPREAD_MS = 30 * DAY_MS
const STALE_RUN_MS = 2 * 60 * 60 * 1000

export type FirstPlan = { anchor: Date; tier: string }

export function stableHash(text: string): number {
    let hash = 0x811c9dc5
    for (const char of text) {
        hash ^= char.codePointAt(0) as number
        hash = Math.imul(hash, 0x01000193) >>> 0
    }
    return hash
}

export function reviewAnchor(db: Db, now: Date): Date {
    const stored = getMeta(db, 'review_anchor')
    if (stored) return new Date(stored)
    setMeta(db, 'review_anchor', now.toISOString())
    return now
}

export function firstDate(
    first: FirstPlan,
    appId: string,
    kind: ReviewKind,
): Date {
    const half = FIRST_SPREAD_MS / 2
    const offset = stableHash(`${appId}:${kind}`) % half
    return new Date(
        first.anchor.getTime() + (first.tier === 'prod' ? 0 : half) + offset,
    )
}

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
    first?: FirstPlan,
): KindSchedule {
    const last = db
        .query<{ startedAt: string; status: string }, [string, string]>(
            `SELECT started_at AS startedAt, status FROM reviews
             WHERE app_id = ? AND kind = ? AND status IN ('ok', 'failed', 'running')
             ORDER BY id DESC LIMIT 1`,
        )
        .get(appId, kind)
    if (!last) {
        const planned = first ? firstDate(first, appId, kind) : now
        return {
            kind,
            lastRun: null,
            nextRun: planned.toISOString(),
            due: planned.getTime() <= now.getTime(),
            detail:
                first ? 'first review, spread over 30 days' : 'never reviewed',
        }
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
    first?: FirstPlan,
): KindSchedule[] {
    return REVIEW_KINDS.map((kind) =>
        kindSchedule(db, appId, kind, now, intervalMs, first),
    )
}
