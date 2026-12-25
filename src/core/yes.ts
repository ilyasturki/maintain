import type { Db } from './db.ts'
import type { Plan } from './finding.ts'
import { getMeta, setMeta } from './meta.ts'

export type MovedPackage = {
    path: string
    name: string
    from: string | null
    to: string | null
    // Every version that arrived, `to` being the newest.
    came?: string[]
    // Every version that left, `from` being the newest.
    went?: string[]
    // Whether the package is still there once those have left.
    stays?: boolean
}

// What the owner was shown of an update made by its recipe alone.
export type Shown = {
    attempt: number
    headSha: string
    files: string[]
    moved: MovedPackage[]
    strength: string
    plan: Plan
}

const shownKey = (id: string): string => `shown:${id}`
const yesKey = (id: string): string => `yes:${id}`

const read = (db: Db, key: string): Shown | null =>
    JSON.parse(getMeta(db, key) ?? 'null') as Shown | null

export const shownOf = (db: Db, id: string): Shown | null =>
    read(db, shownKey(id))

export const keepShown = (db: Db, id: string, shown: Shown): void =>
    setMeta(db, shownKey(id), JSON.stringify(shown))

// The owner's yes to an update that is being made again: it is spent by the first thing that ends it.
export const yesOf = (db: Db, id: string): Shown | null => read(db, yesKey(id))

export const hasYes = (db: Db, id: string): boolean =>
    getMeta(db, yesKey(id)) !== null

// The same, for a query on findings named `f`.
export const HAS_YES =
    "EXISTS (SELECT 1 FROM meta WHERE meta.key = 'yes:' || f.id)"

export const keepYes = (db: Db, id: string, shown: Shown): void =>
    setMeta(db, yesKey(id), JSON.stringify(shown))

export const dropYes = (db: Db, id: string): void =>
    setMeta(db, yesKey(id), null)

export function forgetYeses(db: Db, appId: string): void {
    db.query(
        `DELETE FROM meta WHERE key IN (
            SELECT 'yes:' || id FROM findings WHERE app_id = $appId
            UNION ALL SELECT 'shown:' || id FROM findings WHERE app_id = $appId)`,
    ).run({ appId })
}
