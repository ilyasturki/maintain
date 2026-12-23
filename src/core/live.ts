import type { Db } from './db.ts'
import type { Json, StepName } from './types.ts'

export const LIVE_KINDS = [
    'step',
    'say',
    'tool',
    'command',
    'limit',
    'done',
    'state',
] as const
export type LiveKind = (typeof LIVE_KINDS)[number]

export type RunEvent = {
    id: number
    ts: string
    appId: string | null
    changeId: string | null
    runId: number | null
    kind: LiveKind
    sentence: string
    step: StepName | null
    state: string | null
}

export type NewRunEvent = Omit<
    RunEvent,
    'id' | 'step' | 'state' | 'appId' | 'changeId' | 'runId'
> & {
    appId?: string | null
    changeId?: string | null
    runId?: number | null
    step?: StepName | null
    state?: string | null
    detail?: Json
}

export function recordRunEvent(db: Db, event: NewRunEvent): number {
    const result = db
        .query(
            `INSERT INTO run_events (ts, app_id, change_id, run_id, kind, sentence, step, state, detail)
             VALUES ($ts, $appId, $changeId, $runId, $kind, $sentence, $step, $state, $detail)`,
        )
        .run({
            ts: event.ts,
            appId: event.appId ?? null,
            changeId: event.changeId ?? null,
            runId: event.runId ?? null,
            kind: event.kind,
            sentence: event.sentence,
            step: event.step ?? null,
            state: event.state ?? null,
            detail: JSON.stringify(event.detail ?? null),
        })
    return Number(result.lastInsertRowid)
}

export function runEventsOf(
    db: Db,
    runId: number,
): (RunEvent & { detail: Json })[] {
    return db
        .query<RunEvent & { detail: string | null }, [number]>(
            `SELECT id, ts, app_id AS appId, change_id AS changeId, run_id AS runId,
                kind, sentence, step, state, detail
             FROM run_events WHERE run_id = ? ORDER BY id`,
        )
        .all(runId)
        .map((row) => ({ ...row, detail: JSON.parse(row.detail ?? 'null') }))
}

export function lastRunEventId(db: Db): number {
    return (
        db
            .query<{ id: number | null }, []>(
                'SELECT MAX(id) AS id FROM run_events',
            )
            .get()?.id ?? 0
    )
}

export function runEventsAfter(
    db: Db,
    after: number,
    changeId: string | null = null,
    limit = 200,
): RunEvent[] {
    return db
        .query<RunEvent, [number, string | null, string | null, number]>(
            `SELECT id, ts, app_id AS appId, change_id AS changeId, run_id AS runId,
                kind, sentence, step, state
             FROM run_events WHERE id > ? AND (? IS NULL OR change_id = ?) ORDER BY id LIMIT ?`,
        )
        .all(after, changeId, changeId, limit)
}
