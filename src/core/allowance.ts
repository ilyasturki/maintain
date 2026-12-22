import type { Db } from './db.ts'
import { UsageError } from './errors.ts'
import { getMeta, setMeta } from './meta.ts'

export type Span = 'short' | 'week' | 'day'

export type Allowance = {
    engine: string
    span: Span
    usedPercent: number | null
    spentUsd: number | null
    resetsAt: string | null
    readAt: string
}

const HOUR_MS = 3_600_000
const WEEK_MS = 7 * 24 * HOUR_MS
const LIMIT_KEY = 'fix_parked_until'
const STOP_KEY = 'ai_stop_percent'
export const DEFAULT_STOP_PERCENT = 60

export function recordAllowance(db: Db, row: Allowance): void {
    db.query(
        `INSERT INTO allowance (engine, span, used_percent, spent_usd, resets_at, read_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT (engine, span) DO UPDATE SET used_percent = excluded.used_percent,
            spent_usd = excluded.spent_usd, resets_at = excluded.resets_at, read_at = excluded.read_at`,
    ).run(
        row.engine,
        row.span,
        row.usedPercent,
        row.spentUsd,
        row.resetsAt,
        row.readAt,
    )
}

// A window whose reset has passed says nothing about the current one.
export function readAllowance(db: Db, span: Span, now: Date): Allowance | null {
    const row = db
        .query<Allowance, [string]>(
            `SELECT engine, span, used_percent AS usedPercent, spent_usd AS spentUsd,
                resets_at AS resetsAt, read_at AS readAt
             FROM allowance WHERE span = ? ORDER BY read_at DESC LIMIT 1`,
        )
        .get(span)
    if (!row) return null
    return row.resetsAt && Date.parse(row.resetsAt) <= now.getTime() ?
            null
        :   row
}

export function stopPercent(db: Db): number {
    return Number(getMeta(db, STOP_KEY) ?? DEFAULT_STOP_PERCENT)
}

export function setStopPercent(db: Db, percent: unknown): void {
    if (
        typeof percent !== 'number'
        || !Number.isInteger(percent)
        || percent < 5
        || percent > 100
    )
        throw new UsageError('Choose a share between 5 and 100 percent')
    setMeta(db, STOP_KEY, String(percent))
}

export type AiStop = { reason: 'limit' | 'share'; until: string }

export function aiStop(db: Db, now: Date): AiStop | null {
    const limited = getMeta(db, LIMIT_KEY)
    if (limited && Date.parse(limited) > now.getTime())
        return { reason: 'limit', until: limited }
    const week = readAllowance(db, 'week', now)
    if (week?.usedPercent == null || week.usedPercent < stopPercent(db))
        return null
    return {
        reason: 'share',
        until: week.resetsAt ?? new Date(now.getTime() + HOUR_MS).toISOString(),
    }
}

// An equal part each of what the owner leaves to the AI, so one app cannot use it all.
export function appShare(db: Db, joining = 0): number {
    const apps =
        db
            .query<{ n: number }, []>(
                'SELECT COUNT(*) AS n FROM apps WHERE focus IS NOT NULL AND paused = 0',
            )
            .get()?.n ?? 0
    return stopPercent(db) / Math.max(1, apps + joining)
}

export function overShare(db: Db, appId: string, now: Date): boolean {
    const resetsAt = readAllowance(db, 'week', now)?.resetsAt
    const since = (resetsAt ? Date.parse(resetsAt) : now.getTime()) - WEEK_MS
    const used =
        db
            .query<{ used: number | null }, [string, string]>(
                'SELECT SUM(week_share) AS used FROM agent_runs WHERE app_id = ? AND started_at >= ?',
            )
            .get(appId, new Date(since).toISOString())?.used ?? 0
    return used >= appShare(db)
}
