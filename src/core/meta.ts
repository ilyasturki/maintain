import type { Db } from './db.ts'
import { recordEvent } from './events.ts'

export function getMeta(db: Db, key: string): string | null {
    return (
        db
            .query<{ value: string }, [string]>(
                'SELECT value FROM meta WHERE key = ?',
            )
            .get(key)?.value ?? null
    )
}

export function setMeta(db: Db, key: string, value: string | null): void {
    if (value === null) db.query('DELETE FROM meta WHERE key = ?').run(key)
    else
        db.query(
            'INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value',
        ).run(key, value)
}

export function isGloballyPaused(db: Db): boolean {
    return getMeta(db, 'paused') === '1'
}

export function setGlobalPause(db: Db, paused: boolean, now: Date): void {
    db.transaction(() => {
        setMeta(db, 'paused', paused ? '1' : null)
        recordEvent(db, {
            ts: now.toISOString(),
            appId: null,
            findingId: null,
            actor: 'user',
            action: paused ? 'paused' : 'resumed',
        })
    })()
}
