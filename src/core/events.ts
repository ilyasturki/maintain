import type { Db } from './db.ts'
import type { Actor, Json } from './types.ts'

export type EventInput = {
    ts: string
    appId: string | null
    findingId: string | null
    actor: Actor
    action: string
    detail?: Json
}

export function recordEvent(db: Db, event: EventInput): number {
    const result = db
        .query(
            `INSERT INTO events (ts, app_id, finding_id, actor, action, detail)
             VALUES ($ts, $appId, $findingId, $actor, $action, $detail)`,
        )
        .run({
            ts: event.ts,
            appId: event.appId,
            findingId: event.findingId,
            actor: event.actor,
            action: event.action,
            detail: JSON.stringify(event.detail ?? null),
        })
    return Number(result.lastInsertRowid)
}

// It was made again, or changed by others, since the owner last answered.
export const isRemade = (db: Db, findingId: string): boolean =>
    db
        .query(
            `SELECT 1 FROM events WHERE finding_id = $id AND action IN ('redo', 'approve_blocked')
             AND id > COALESCE((SELECT MAX(id) FROM events WHERE finding_id = $id AND actor = 'user'), 0) LIMIT 1`,
        )
        .get({ id: findingId }) !== null
