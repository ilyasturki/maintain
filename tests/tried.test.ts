import { expect, test } from 'bun:test'
import { join } from 'node:path'
import { openHome } from '../src/core/db.ts'
import { noteTried, triedOf } from '../src/core/tried.ts'
import { makeHome } from './kit.ts'

test('the last check holds what was done together, and only that', () => {
    const home = makeHome()
    const db = openHome(join(home.path, 'state'))
    const day = (n: number) => new Date(Date.UTC(2026, 5, n, 10))
    expect(triedOf(db, 'shop')).toBeNull()
    noteTried(db, 'shop', 'checks', false, day(1))
    noteTried(db, 'shop', 'copy', true, day(3))
    noteTried(db, 'shop', 'page', true, day(3))
    expect(triedOf(db, 'shop')).toEqual({
        at: day(3).toISOString(),
        ok: true,
        items: [
            { text: 'Your first page opened', ok: true },
            { text: 'A copy of your app started', ok: true },
        ],
    })
    noteTried(db, 'shop', 'checks', false, day(3))
    expect(triedOf(db, 'shop')).toMatchObject({ ok: false })
    expect(triedOf(db, 'shop')?.items).toHaveLength(3)
    expect(triedOf(db, 'other')).toBeNull()
    db.close()
    home.cleanup()
})
