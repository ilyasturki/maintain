import type { Db } from '../core/db.ts'
import type { Drops, ReviewKind } from './types.ts'

export type ReviewStatus = 'running' | 'ok' | 'failed' | 'limited' | 'skipped'

export type ReviewRecord = {
    id: number
    appId: string
    kind: ReviewKind
    startedAt: string
    finishedAt: string | null
    status: ReviewStatus
    headSha: string | null
    dossierHash: string | null
    promptVersion: number | null
    promptHash: string | null
    model: string | null
    costUsd: number
    durationMs: number | null
    kept: number
    dropped: number
    drops: Drops
    error: string | null
    manual: boolean
}

const COLUMNS = `id, app_id AS appId, kind, started_at AS startedAt, finished_at AS finishedAt,
    status, head_sha AS headSha, dossier_hash AS dossierHash, prompt_version AS promptVersion,
    prompt_hash AS promptHash, model, cost_usd AS costUsd, duration_ms AS durationMs,
    kept, dropped, drops, error, manual`

type Row = Omit<ReviewRecord, 'drops' | 'manual'> & {
    drops: string
    manual: number
}

const toRecord = (row: Row): ReviewRecord => ({
    ...row,
    drops: JSON.parse(row.drops) as Drops,
    manual: row.manual === 1,
})

export function startReview(
    db: Db,
    input: {
        appId: string
        kind: ReviewKind
        now: Date
        headSha: string | null
        dossierHash: string | null
        dossier: string | null
        promptVersion: number
        promptHash: string
        model: string
        manual: boolean
    },
): number {
    const result = db
        .query(
            `INSERT INTO reviews (app_id, kind, started_at, head_sha, dossier_hash, dossier, prompt_version, prompt_hash, model, manual)
             VALUES ($appId, $kind, $startedAt, $headSha, $dossierHash, $dossier, $promptVersion, $promptHash, $model, $manual)`,
        )
        .run({
            appId: input.appId,
            kind: input.kind,
            startedAt: input.now.toISOString(),
            headSha: input.headSha,
            dossierHash: input.dossierHash,
            dossier: input.dossier,
            promptVersion: input.promptVersion,
            promptHash: input.promptHash,
            model: input.model,
            manual: input.manual ? 1 : 0,
        })
    return Number(result.lastInsertRowid)
}

export function finishReview(
    db: Db,
    id: number,
    input: {
        now: Date
        status: ReviewStatus
        costUsd: number
        durationMs: number
        kept: number
        dropped: number
        drops: Drops
        answer: string | null
        error: string | null
    },
): void {
    db.query(
        `UPDATE reviews SET finished_at = $finishedAt, status = $status, cost_usd = $costUsd,
            duration_ms = $durationMs, kept = $kept, dropped = $dropped, drops = $drops,
            answer = $answer, error = $error WHERE id = $id`,
    ).run({
        id,
        finishedAt: input.now.toISOString(),
        status: input.status,
        costUsd: input.costUsd,
        durationMs: input.durationMs,
        kept: input.kept,
        dropped: input.dropped,
        drops: JSON.stringify(input.drops),
        answer: input.answer,
        error: input.error,
    })
}

export function getReview(db: Db, id: number): ReviewRecord | null {
    const row = db
        .query<Row, [number]>(`SELECT ${COLUMNS} FROM reviews WHERE id = ?`)
        .get(id)
    return row ? toRecord(row) : null
}

export function listReviews(
    db: Db,
    appId?: string,
    limit = 50,
): ReviewRecord[] {
    return db
        .query<Row, [string | null, string | null, number]>(
            `SELECT ${COLUMNS} FROM reviews WHERE (? IS NULL OR app_id = ?) ORDER BY id DESC LIMIT ?`,
        )
        .all(appId ?? null, appId ?? null, limit)
        .map(toRecord)
}

export function reviewAnswer(db: Db, id: number): string | null {
    return (
        db
            .query<{ answer: string | null }, [number]>(
                'SELECT answer FROM reviews WHERE id = ?',
            )
            .get(id)?.answer ?? null
    )
}

export function monthStart(now: Date): string {
    return new Date(
        Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1),
    ).toISOString()
}

export function spentThisMonth(db: Db, now: Date): number {
    const since = monthStart(now)
    const total = (table: string): number =>
        db
            .query<{ total: number | null }, [string]>(
                `SELECT SUM(cost_usd) AS total FROM ${table} WHERE started_at >= ?`,
            )
            .get(since)?.total ?? 0
    return total('reviews') + total('job_runs')
}
