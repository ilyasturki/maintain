import type { Db } from '../core/db.ts'
import type { JobKind, JobState, JobStatus } from './types.ts'

type StateRow = {
    job: string
    appId: string
    lastRun: string | null
    lastStatus: JobStatus | null
    lastReason: string | null
    lastFound: number | null
    failures: number
    disabled: number
}

const STATE_COLUMNS = `job, app_id AS appId, last_run AS lastRun, last_status AS lastStatus,
    last_reason AS lastReason, last_found AS lastFound, failures, disabled`

const toState = (row: StateRow): JobState => ({
    ...row,
    disabled: row.disabled === 1,
})

export function getState(db: Db, job: string, appId: string): JobState | null {
    const row = db
        .query<StateRow, [string, string]>(
            `SELECT ${STATE_COLUMNS} FROM job_state WHERE job = ? AND app_id = ?`,
        )
        .get(job, appId)
    return row ? toState(row) : null
}

export function listStates(db: Db, job?: string): JobState[] {
    return db
        .query<StateRow, [string | null, string | null]>(
            `SELECT ${STATE_COLUMNS} FROM job_state WHERE (? IS NULL OR job = ?) ORDER BY job, app_id`,
        )
        .all(job ?? null, job ?? null)
        .map(toState)
}

export function saveState(
    db: Db,
    state: Omit<JobState, 'disabled'> & { disabled?: boolean },
): void {
    db.query(
        `INSERT INTO job_state (job, app_id, last_run, last_status, last_reason, last_found, failures, disabled)
         VALUES ($job, $appId, $lastRun, $lastStatus, $lastReason, $lastFound, $failures, $disabled)
         ON CONFLICT (job, app_id) DO UPDATE SET last_run = $lastRun, last_status = $lastStatus,
            last_reason = $lastReason, last_found = $lastFound, failures = $failures,
            disabled = $disabled`,
    ).run({
        job: state.job,
        appId: state.appId,
        lastRun: state.lastRun,
        lastStatus: state.lastStatus,
        lastReason: state.lastReason,
        lastFound: state.lastFound,
        failures: state.failures,
        disabled: state.disabled ? 1 : 0,
    })
}

export function setDisabled(
    db: Db,
    job: string,
    appId: string,
    disabled: boolean,
    resetFailures: boolean,
): void {
    db.query(
        `INSERT INTO job_state (job, app_id, failures, disabled) VALUES (?, ?, 0, ?)
         ON CONFLICT (job, app_id) DO UPDATE SET disabled = excluded.disabled,
            failures = CASE WHEN ? = 1 THEN 0 ELSE failures END`,
    ).run(job, appId, disabled ? 1 : 0, resetFailures ? 1 : 0)
}

export type RunRecord = {
    id: number
    job: string
    kind: JobKind
    appId: string
    startedAt: string
    finishedAt: string | null
    status: JobStatus
    reason: string | null
    found: number
    dropped: number
    drops: Record<string, number>
    costUsd: number
    durationMs: number | null
    fileHash: string | null
    promptHash: string | null
    headSha: string | null
    model: string | null
    manual: boolean
}

type RunRow = Omit<RunRecord, 'drops' | 'manual'> & {
    drops: string
    manual: number
}

const RUN_COLUMNS = `id, job, kind, app_id AS appId, started_at AS startedAt, finished_at AS finishedAt,
    status, reason, found, dropped, drops, cost_usd AS costUsd, duration_ms AS durationMs,
    file_hash AS fileHash, prompt_hash AS promptHash, head_sha AS headSha, model, manual`

export function startRun(
    db: Db,
    input: {
        job: string
        kind: JobKind
        appId: string
        now: Date
        fileHash: string
        promptHash: string | null
        headSha: string | null
        model: string | null
        manual: boolean
    },
): number {
    const result = db
        .query(
            `INSERT INTO job_runs (job, kind, app_id, started_at, file_hash, prompt_hash, head_sha, model, manual)
             VALUES ($job, $kind, $appId, $startedAt, $fileHash, $promptHash, $headSha, $model, $manual)`,
        )
        .run({
            job: input.job,
            kind: input.kind,
            appId: input.appId,
            startedAt: input.now.toISOString(),
            fileHash: input.fileHash,
            promptHash: input.promptHash,
            headSha: input.headSha,
            model: input.model,
            manual: input.manual ? 1 : 0,
        })
    return Number(result.lastInsertRowid)
}

export function finishRun(
    db: Db,
    id: number,
    input: {
        now: Date
        status: JobStatus
        reason: string | null
        found: number
        drops: Record<string, number>
        costUsd: number
        durationMs: number
        answer?: string | null
    },
): void {
    db.query(
        `UPDATE job_runs SET finished_at = $finishedAt, status = $status, reason = $reason,
            found = $found, dropped = $dropped, drops = $drops, cost_usd = $costUsd,
            duration_ms = $durationMs, answer = $answer WHERE id = $id`,
    ).run({
        id,
        finishedAt: input.now.toISOString(),
        status: input.status,
        reason: input.reason,
        found: input.found,
        dropped: Object.values(input.drops).reduce((n, v) => n + v, 0),
        drops: JSON.stringify(input.drops),
        costUsd: input.costUsd,
        durationMs: input.durationMs,
        answer: input.answer ?? null,
    })
}

export function listRuns(db: Db, job?: string, limit = 50): RunRecord[] {
    return db
        .query<RunRow, [string | null, string | null, number]>(
            `SELECT ${RUN_COLUMNS} FROM job_runs WHERE (? IS NULL OR job = ?) ORDER BY id DESC LIMIT ?`,
        )
        .all(job ?? null, job ?? null, limit)
        .map((row) => ({
            ...row,
            drops: JSON.parse(row.drops) as Record<string, number>,
            manual: row.manual === 1,
        }))
}

export function monthCost(db: Db, job: string, since: string): number {
    return (
        db
            .query<{ total: number | null }, [string, string]>(
                'SELECT SUM(cost_usd) AS total FROM job_runs WHERE job = ? AND started_at >= ?',
            )
            .get(job, since)?.total ?? 0
    )
}

export function trustedHash(db: Db, appId: string, job: string): string | null {
    return (
        db
            .query<{ hash: string }, [string, string]>(
                'SELECT hash FROM job_trust WHERE app_id = ? AND job = ?',
            )
            .get(appId, job)?.hash ?? null
    )
}

export function trust(
    db: Db,
    appId: string,
    job: string,
    hash: string,
    now: Date,
): void {
    db.query(
        `INSERT INTO job_trust (app_id, job, hash, trusted_at) VALUES (?, ?, ?, ?)
         ON CONFLICT (app_id, job) DO UPDATE SET hash = excluded.hash, trusted_at = excluded.trusted_at`,
    ).run(appId, job, hash, now.toISOString())
}

export function resetJob(db: Db, job: string, appId: string): void {
    db.query(
        `INSERT INTO job_state (job, app_id, failures, disabled) VALUES (?, ?, 0, 0)
         ON CONFLICT (job, app_id) DO UPDATE SET failures = 0, disabled = 0, last_run = NULL`,
    ).run(job, appId)
}
