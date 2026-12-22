import type { Db } from '../core/db.ts'
import { getMeta } from '../core/meta.ts'
import { DAY_MS } from '../core/settings.ts'
import type { Focus } from '../core/types.ts'
import { CAPS, type ReviewKind } from './types.ts'

const RETRY_MS = DAY_MS
const STALE_RUN_MS = 2 * 60 * 60 * 1000

const WAITING: Partial<Record<ReviewKind, string>> = {
    bugs: "f.state IN ('open', 'queued', 'fixing', 'proposed', 'needs_you')",
    ideas: "f.state = 'open' AND f.intent IS NULL AND f.hold = 0 AND c.accepted_at IS NULL",
}

export function kindsFor(focus: Focus | null | undefined): ReviewKind[] {
    if (focus === 'fix') return ['bugs']
    if (focus === 'build') return ['ideas']
    return []
}

export function waitingOf(db: Db, appId: string, kind: ReviewKind): number {
    const where = WAITING[kind]
    if (!where) return 0
    return (
        db
            .query<{ n: number }, [string, string]>(
                `SELECT COUNT(*) AS n FROM findings f LEFT JOIN changes c ON c.id = f.id
                 WHERE f.app_id = ? AND f.detector = ? AND ${where}`,
            )
            .get(appId, `review/${kind}`)?.n ?? 0
    )
}

export function foundNothing(db: Db, appId: string, kind: ReviewKind): boolean {
    const last = db
        .query<{ kept: number }, [string, string]>(
            `SELECT kept FROM reviews WHERE app_id = ? AND kind = ? AND status = 'ok'
             ORDER BY id DESC LIMIT 1`,
        )
        .get(appId, kind)
    return last?.kept === 0
}

export const unchangedKey = (appId: string, kind: ReviewKind): string =>
    `review_unchanged:${appId}:${kind}`

export type KindSchedule = {
    kind: ReviewKind
    lastRun: string | null
    nextRun: string
    due: boolean
    detail: string
    since?: string
}

export function jobSchedule(
    db: Db,
    appId: string,
    kind: ReviewKind,
    now: Date,
    intervalMs: number,
): KindSchedule {
    const runs = db
        .query<
            {
                startedAt: string
                status: string
                kept: number
                head: string | null
            },
            [string, string]
        >(
            `SELECT started_at AS startedAt, status, kept, head_sha AS head FROM reviews
             WHERE app_id = ? AND kind = ? AND status IN ('ok', 'failed', 'running')
             ORDER BY id DESC LIMIT 5`,
        )
        .all(appId, kind)
    const last = runs[0]
    const waiting = waitingOf(db, appId, kind)
    const row = (next: number, detail: string, since?: string | null) => ({
        kind,
        lastRun: last?.startedAt ?? null,
        nextRun: new Date(next).toISOString(),
        due: next <= now.getTime(),
        detail,
        ...(since ? { since } : {}),
    })
    if (kind === 'ideas' && waiting >= CAPS.ideas)
        return row(
            now.getTime() + intervalMs,
            'ideas are waiting for an answer',
        )
    if (!last) return row(now.getTime(), 'the job just started')
    if (last.status === 'running')
        return row(
            Date.parse(last.startedAt) + STALE_RUN_MS,
            'a review is running or died',
        )
    if (last.status === 'failed')
        return row(
            Date.parse(last.startedAt) + Math.min(RETRY_MS, intervalMs),
            'the last review failed, retried daily',
        )
    const filled = runs.findIndex((r) => r.status !== 'ok' || r.kept > 0)
    const empty = filled === -1 ? runs.length : filled
    const wait =
        empty > 0 ? intervalMs * Math.min(2 ** empty, 4)
        : waiting === 0 ? DAY_MS
        : intervalMs
    const checked = getMeta(db, unchangedKey(appId, kind))
    const next = Math.max(
        Date.parse(last.startedAt) + wait,
        checked ? Date.parse(checked) + DAY_MS : 0,
    )
    return row(
        next,
        empty > 0 ? 'the last look found nothing'
        : waiting === 0 ? 'nothing left to do'
        : `every ${Math.round(intervalMs / DAY_MS)} days, when the app changed`,
        empty > 0 || waiting > 0 ? last.head : null,
    )
}
