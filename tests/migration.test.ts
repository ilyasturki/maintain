import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import { SCHEMA_VERSION, migrate } from '../src/core/db.ts'

type Column = {
    name: string
    type: string
    notnull: number
    dflt_value: string | null
}

const columns = (db: Database): Column[] =>
    db.query<Column, []>('PRAGMA table_info(findings)').all()

const indexes = (db: Database): string[] =>
    db
        .query<{ name: string }, []>('PRAGMA index_list(findings)')
        .all()
        .map((row) => row.name)
        .toSorted()

function oldDb(): Database {
    const db = new Database(':memory:', { strict: true })
    db.exec('PRAGMA foreign_keys = ON')
    migrate(db, 4)
    return db
}

test('the findings rebuild keeps every old column, index, row and attempt', () => {
    const db = oldDb()
    const before = columns(db)
    const beforeIndexes = indexes(db)
    db.exec(
        `INSERT INTO apps (id, name, path, default_branch, added_at) VALUES ('a', 'a', '/a', 'main', 't')`,
    )
    db.exec(`INSERT INTO findings (id, app_id, watcher, detector, kind, subject, severity, title, fix, first_seen, last_seen, hold, merged_alone, watch, dismiss_reason)
        VALUES ('f1', 'a', 'deps', 'd', 'k', 's', 'low', 't', 'agent', 't', 't', 1, 1, 'green', 'because')`)
    db.exec(
        `INSERT INTO attempts (finding_id, n, started_at, how) VALUES ('f1', 1, 't', 'agent')`,
    )

    migrate(db)

    expect(db.query('PRAGMA user_version').get()).toEqual({
        user_version: SCHEMA_VERSION,
    })
    const after = columns(db)
    expect(after.map((c) => c.name)).toEqual([
        ...before.map((c) => c.name),
        'dismiss_until',
    ])
    for (const column of before) {
        const kept = after.find((c) => c.name === column.name)
        expect(kept).toEqual(column)
    }
    expect(indexes(db)).toEqual(beforeIndexes)
    expect(
        db
            .query(
                'SELECT hold, merged_alone, watch, dismiss_reason, dismiss_until FROM findings',
            )
            .get(),
    ).toEqual({
        hold: 1,
        merged_alone: 1,
        watch: 'green',
        dismiss_reason: 'because',
        dismiss_until: null,
    })
    expect(db.query('SELECT COUNT(*) AS n FROM attempts').get()).toEqual({
        n: 1,
    })
    expect(db.query('PRAGMA foreign_key_check').all()).toEqual([])
    expect(db.query('PRAGMA foreign_keys').get()).toEqual({ foreign_keys: 1 })
    expect(
        db
            .query(
                "SELECT name FROM sqlite_master WHERE type IN ('trigger', 'view') AND sql LIKE '%findings%'",
            )
            .all(),
    ).toEqual([])
})

test('after the rebuild feature is a fix kind, nonsense is not, and deleting a finding still cascades', () => {
    const db = oldDb()
    migrate(db)
    db.exec(
        `INSERT INTO apps (id, name, path, default_branch, added_at) VALUES ('a', 'a', '/a', 'main', 't')`,
    )
    const insert = (id: string, fix: string) =>
        db.exec(`INSERT INTO findings (id, app_id, watcher, detector, kind, subject, severity, title, fix, first_seen, last_seen)
            VALUES ('${id}', 'a', 'review', 'review', 'idea', '${id}', 'info', 't', '${fix}', 't', 't')`)
    insert('f1', 'feature')
    expect(() => insert('f2', 'nonsense')).toThrow(/CHECK/)
    db.exec(
        `INSERT INTO attempts (finding_id, n, started_at, how) VALUES ('f1', 1, 't', 'agent')`,
    )
    db.exec(`DELETE FROM findings WHERE id = 'f1'`)
    expect(db.query('SELECT COUNT(*) AS n FROM attempts').get()).toEqual({
        n: 0,
    })
})
