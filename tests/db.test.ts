import { expect, test } from 'bun:test'
import { SCHEMA_VERSION, openDb, schemaVersion } from '../src/core/db.ts'
import { recordEvent } from '../src/core/events.ts'

const open = () => openDb(':memory:')

test('migrations apply once and the schema version sticks', () => {
    const db = open()
    expect(schemaVersion(db)).toBe(SCHEMA_VERSION)
    const tables = db
        .query<{ name: string }, []>(
            "SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name",
        )
        .all()
        .map((row) => row.name)
    expect(tables).toEqual(
        expect.arrayContaining([
            'apps',
            'attempts',
            'events',
            'findings',
            'meta',
            'notifications',
            'runs',
        ]),
    )
})

test('events are append-only: a trigger refuses an update and a delete', () => {
    const db = open()
    const id = recordEvent(db, {
        ts: '2026-01-01T00:00:00.000Z',
        appId: null,
        findingId: null,
        actor: 'user',
        action: 'test',
    })
    expect(() =>
        db.query('UPDATE events SET action = ? WHERE id = ?').run('x', id),
    ).toThrow(/append-only/)
    expect(() => db.query('DELETE FROM events WHERE id = ?').run(id)).toThrow(
        /append-only/,
    )
    expect(db.query('SELECT COUNT(*) AS n FROM events').get()).toEqual({ n: 1 })
})
