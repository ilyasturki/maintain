import type { Db } from '../core/db.ts'
import { recordEvent } from '../core/events.ts'
import type { Message } from './types.ts'

export type Pending = {
    id: number
    kind: Message['kind']
    findingId: string | null
    reason: string | null
    message: Message
    attempts: number
    channelsDone: string[]
    createdAt: string
}

type Row = {
    id: number
    kind: Message['kind']
    findingId: string | null
    reason: string | null
    payload: string
    attempts: number
    channelsDone: string
    createdAt: string
}

export function enqueue(
    db: Db,
    message: Message,
    now: Date,
    key?: { findingId: string; reason: string },
): number | null {
    const result = db
        .query(
            `INSERT OR IGNORE INTO notifications
                (kind, finding_id, reason, title, body, link, priority, payload, created_at)
             VALUES ($kind, $findingId, $reason, $title, $body, $link, $priority, $payload, $createdAt)`,
        )
        .run({
            kind: message.kind,
            findingId: key?.findingId ?? null,
            reason: key?.reason ?? null,
            title: message.title,
            body: message.body,
            link: message.link,
            priority: message.priority,
            payload: JSON.stringify(message),
            createdAt: now.toISOString(),
        })
    return result.changes === 0 ? null : Number(result.lastInsertRowid)
}

export function pending(db: Db): Pending[] {
    return db
        .query<Row, []>(
            `SELECT id, kind, finding_id AS findingId, reason, payload, attempts,
                channels_done AS channelsDone, created_at AS createdAt
             FROM notifications WHERE sent_at IS NULL ORDER BY id`,
        )
        .all()
        .map((row) => ({
            id: row.id,
            kind: row.kind,
            findingId: row.findingId,
            reason: row.reason,
            message: JSON.parse(row.payload) as Message,
            attempts: row.attempts,
            channelsDone: JSON.parse(row.channelsDone) as string[],
            createdAt: row.createdAt,
        }))
}

export function recordAttempt(
    db: Db,
    item: Pending,
    result: { done: string[]; errors: Record<string, string> },
    now: Date,
): 'sent' | 'failed' {
    const failed = Object.keys(result.errors).length > 0
    const error =
        failed ?
            Object.entries(result.errors)
                .map(([channel, message]) => `${channel}: ${message}`)
                .join('; ')
        :   null
    db.transaction(() => {
        db.query(
            `UPDATE notifications SET attempts = attempts + 1, channels_done = ?,
                last_error = ?, sent_at = ? WHERE id = ?`,
        ).run(
            JSON.stringify(result.done),
            error,
            failed ? null : now.toISOString(),
            item.id,
        )
        if (failed && item.attempts === 0)
            recordEvent(db, {
                ts: now.toISOString(),
                appId: null,
                findingId: item.findingId,
                actor: 'daemon',
                action: 'notify_failed',
                detail: { kind: item.kind, error },
            })
        if (!failed)
            recordEvent(db, {
                ts: now.toISOString(),
                appId: null,
                findingId: item.findingId,
                actor: 'daemon',
                action: 'notified',
                detail: {
                    kind: item.kind,
                    title: item.message.title,
                    channels: result.done,
                    attempts: item.attempts + 1,
                },
            })
    })()
    return failed ? 'failed' : 'sent'
}

export function drop(db: Db, item: Pending, now: Date): void {
    db.transaction(() => {
        db.query('UPDATE notifications SET sent_at = ? WHERE id = ?').run(
            now.toISOString(),
            item.id,
        )
        recordEvent(db, {
            ts: now.toISOString(),
            appId: null,
            findingId: item.findingId,
            actor: 'daemon',
            action: 'notify_dropped',
            detail: { kind: item.kind, title: item.message.title },
        })
    })()
}
