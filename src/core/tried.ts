import type { Db } from './db.ts'
import { getMeta, setMeta } from './meta.ts'

// What can be done to an app to check it, and how each is told to its owner.
const SAID = {
    page: ['Your first page opened', 'Your first page did not open'],
    copy: ['A copy of your app started', 'A copy of your app did not start'],
    checks: [
        'The checks your app came with passed',
        'The checks your app came with failed',
    ],
} as const

export type Check = keyof typeof SAID
type Done = Partial<Record<Check, { at: string; ok: boolean }>>

// Further apart than this, two things were not the same check.
const TOGETHER_MS = 24 * 60 * 60_000

const doneOf = (db: Db, appId: string): Done =>
    JSON.parse(getMeta(db, `tried:${appId}`) ?? '{}') as Done

export function noteTried(
    db: Db,
    appId: string,
    check: Check,
    ok: boolean,
    now: Date,
): void {
    setMeta(
        db,
        `tried:${appId}`,
        JSON.stringify({
            ...doneOf(db, appId),
            [check]: { at: now.toISOString(), ok },
        }),
    )
}

export function triedOf(db: Db, appId: string) {
    const done = doneOf(db, appId)
    const times = Object.values(done).map(({ at }) => Date.parse(at))
    if (times.length === 0) return null
    const last = Math.max(...times)
    const items = (Object.keys(SAID) as Check[]).flatMap((check) => {
        const one = done[check]
        return one && last - Date.parse(one.at) <= TOGETHER_MS ?
                [{ text: SAID[check][one.ok ? 0 : 1], ok: one.ok }]
            :   []
    })
    return {
        at: new Date(last).toISOString(),
        ok: items.every(({ ok }) => ok),
        items,
    }
}
