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
