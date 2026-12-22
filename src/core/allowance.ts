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
export const LIMIT_KEY = 'fix_parked_until'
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
    if (row.span === 'week' && row.usedPercent !== null)
        learnRate(db, row.engine, {
            percent: row.usedPercent,
            resetsAt: row.resetsAt,
            at: row.readAt,
        })
}

type Reading = { percent: number; resetsAt: string | null; at: string }
type Rate = { since: Reading; samples: number[] }

// Readings are whole numbers: a smaller rise is mostly rounding.
const RATE_STEP = 3
const rateKey = (engine: string): string => `ai_rate_${engine}`

const rateOf = (db: Db, engine: string): Rate | null => {
    const said = getMeta(db, rateKey(engine))
    return said ? (JSON.parse(said) as Rate) : null
}

const sameWeek = (a: string | null, b: string | null): boolean =>
    !a || !b || Math.abs(Date.parse(a) - Date.parse(b)) < HOUR_MS

// How much of the week a dollar of runs takes, from the rise between two readings.
function learnRate(db: Db, engine: string, read: Reading): void {
    const rate = rateOf(db, engine)
    const save = (since: Reading, samples: number[]): void =>
        setMeta(db, rateKey(engine), JSON.stringify({ since, samples }))
    const since = rate?.since
    if (
        !since
        || !sameWeek(since.resetsAt, read.resetsAt)
        || read.percent < since.percent
    )
        return save(read, rate?.samples ?? [])
    const runs = db
        .query<{ spent: number | null; running: number }, [string, string]>(
            `SELECT SUM(CASE WHEN ended_at > ?2 THEN cost_usd END) AS spent,
                COUNT(*) FILTER (WHERE status = 'running') AS running
             FROM agent_runs WHERE engine = ?1 AND (ended_at > ?2 OR status = 'running')`,
        )
        .get(engine, since.at)
    const spent = runs?.spent ?? 0
    // Use by others only: it says nothing about what a run takes.
    if (spent === 0) {
        if (!runs?.running) save(read, rate?.samples ?? [])
        return
    }
    const rise = read.percent - since.percent
    if (rise < RATE_STEP) return
    save(read, [...(rate?.samples ?? []), rise / spent].slice(-5))
    db.query(
        `UPDATE agent_runs SET week_share = cost_usd * ?
         WHERE engine = ? AND week_share IS NULL AND cost_usd IS NOT NULL AND started_at >= ?`,
    ).run(
        shareOf(db, engine, 1),
        engine,
        new Date(
            (read.resetsAt ? Date.parse(read.resetsAt) : Date.parse(read.at))
                - WEEK_MS,
        ).toISOString(),
    )
}

// An estimate, in percent of the week; null until the readings have told the rate.
export function shareOf(db: Db, engine: string, usd: number): number | null {
    const samples = rateOf(db, engine)?.samples ?? []
    // Use by others only raises a sample, so the smallest is the nearest.
    return samples.length > 0 ? usd * Math.min(...samples) : null
}

// A window whose reset has passed says nothing about the current one.
export function readAllowance(
    db: Db,
    span: Span,
    now: Date,
    engine: string | null = null,
): Allowance | null {
    const row = db
        .query<Allowance, [string, string | null, string | null]>(
            `SELECT engine, span, used_percent AS usedPercent, spent_usd AS spentUsd,
                resets_at AS resetsAt, read_at AS readAt
             FROM allowance WHERE span = ? AND (? IS NULL OR engine = ?)
             ORDER BY read_at DESC LIMIT 1`,
        )
        .get(span, engine, engine)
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

export type ActiveAi = {
    engine: string
    billing: 'plan' | 'key' | null
    dailyUsd: number
}

const ACTIVE_KEY = 'ai_active'

export const noteActive = (db: Db, ai: ActiveAi): void =>
    setMeta(db, ACTIVE_KEY, JSON.stringify(ai))

export function activeAi(db: Db): ActiveAi | null {
    const said = getMeta(db, ACTIVE_KEY)
    return said ? (JSON.parse(said) as ActiveAi) : null
}

export const forgetLimit = (db: Db): void => setMeta(db, LIMIT_KEY, null)

const midnight = (now: Date, days: number): Date =>
    new Date(now.getFullYear(), now.getMonth(), now.getDate() + days)

export function spentToday(db: Db, engine: string, now: Date): number {
    const row = db
        .query<{ spent: number | null }, [string, string]>(
            `SELECT SUM(cost_usd) AS spent FROM agent_runs
             WHERE engine = ? AND started_at >= ?`,
        )
        .get(engine, midnight(now, 0).toISOString())
    return row?.spent ?? 0
}

const GUESS_KEY = 'fix_parked_guess'
const GUESS_MS = 30 * 60_000

export function parkAi(db: Db, resetsAt: string | null, now: Date): string {
    const until = resetsAt ?? new Date(now.getTime() + GUESS_MS).toISOString()
    setMeta(db, LIMIT_KEY, until)
    setMeta(db, GUESS_KEY, resetsAt ? null : until)
    return until
}

// `guessed`: `until` is only when to try again, not a reset time anyone gave.
export type AiStop = {
    reason: 'limit' | 'share' | 'daily'
    until: string
    guessed?: true
}

const stopped = (
    reason: AiStop['reason'],
    until: string | null | undefined,
    otherwise: string,
): AiStop =>
    until ? { reason, until } : { reason, until: otherwise, guessed: true }

export function aiStop(db: Db, now: Date): AiStop | null {
    const limited = getMeta(db, LIMIT_KEY)
    if (limited && Date.parse(limited) > now.getTime())
        return getMeta(db, GUESS_KEY) === limited ?
                { reason: 'limit', until: limited, guessed: true }
            :   { reason: 'limit', until: limited }
    const active = activeAi(db)
    if (active?.billing === 'key')
        return spentToday(db, active.engine, now) >= active.dailyUsd ?
                { reason: 'daily', until: midnight(now, 1).toISOString() }
            :   null
    const soon = new Date(now.getTime() + HOUR_MS).toISOString()
    const short = readAllowance(db, 'short', now, active?.engine)
    if ((short?.usedPercent ?? 0) >= 100)
        return stopped('limit', short?.resetsAt, soon)
    const week = readAllowance(db, 'week', now, active?.engine)
    if (week?.usedPercent == null || week.usedPercent < stopPercent(db))
        return null
    return stopped('share', week.resetsAt, soon)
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

// When an app that used its part of the week may use the AI again, null while it has some left.
export function shareBackAt(db: Db, appId: string, now: Date): string | null {
    const resetsAt = readAllowance(
        db,
        'week',
        now,
        activeAi(db)?.engine,
    )?.resetsAt
    const since = (resetsAt ? Date.parse(resetsAt) : now.getTime()) - WEEK_MS
    const runs = db
        .query<{ at: string; share: number }, [string, string]>(
            `SELECT started_at AS at, week_share AS share FROM agent_runs
             WHERE app_id = ? AND started_at >= ? AND week_share > 0 ORDER BY started_at`,
        )
        .all(appId, new Date(since).toISOString())
    const share = appShare(db)
    let used = runs.reduce((total, run) => total + run.share, 0)
    if (used < share) return null
    if (resetsAt) return resetsAt
    // No reset time was given: the part comes back as the runs of the last seven days age out.
    for (const run of runs) {
        used -= run.share
        if (used < share)
            return new Date(Date.parse(run.at) + WEEK_MS).toISOString()
    }
    return null
}

export const overShare = (db: Db, appId: string, now: Date): boolean =>
    shareBackAt(db, appId, now) !== null
