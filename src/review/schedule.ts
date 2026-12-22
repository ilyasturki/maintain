import type { Db } from '../core/db.ts'
import { getMeta, setMeta } from '../core/meta.ts'
import { DAY_MS } from '../core/settings.ts'
import type { Focus } from '../core/types.ts'
import { CAPS, type ReviewKind } from './types.ts'

const RETRY_MS = DAY_MS
export const FIRST_SPREAD_MS = 30 * DAY_MS
const STALE_RUN_MS = 2 * 60 * 60 * 1000

const WEEK_MS = 7 * DAY_MS
const MAX_EMPTY_WAIT_MS = 28 * DAY_MS

const WAITING: Partial<Record<ReviewKind, string>> = {
    bugs: "f.state IN ('open', 'queued', 'fixing', 'proposed', 'needs_you')",
    ideas: "f.state = 'open' AND f.intent IS NULL AND f.hold = 0 AND c.accepted_at IS NULL",
}

export function kindsFor(focus: Focus | null | undefined): ReviewKind[] {
    if (focus === 'fix') return ['bugs']
    if (focus === 'build') return ['ideas']
    if (focus === 'maintain') return []
    return ['security', 'health', 'ideas']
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
    since?: string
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

export function jobSchedule(
    db: Db,
    appId: string,
    kind: ReviewKind,
    now: Date,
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
        return row(now.getTime() + WEEK_MS, 'ideas are waiting for an answer')
    if (!last) return row(now.getTime(), 'the job just started')
    if (last.status !== 'ok') return kindSchedule(db, appId, kind, now, WEEK_MS)
    const filled = runs.findIndex((r) => r.status !== 'ok' || r.kept > 0)
    const empty = filled === -1 ? runs.length : filled
    const wait =
        empty > 0 ? Math.min(WEEK_MS * 2 ** empty, MAX_EMPTY_WAIT_MS)
        : waiting === 0 ? DAY_MS
        : WEEK_MS
    const checked = getMeta(db, unchangedKey(appId, kind))
    const next = Math.max(
        Date.parse(last.startedAt) + wait,
        checked ? Date.parse(checked) + DAY_MS : 0,
    )
    return row(
        next,
        empty > 0 ? 'the last look found nothing'
        : waiting === 0 ? 'nothing left to do'
        : 'weekly, when the app changed',
        empty > 0 || waiting > 0 ? last.head : null,
    )
}
