import type { Db } from './db.ts'
import { getMeta, setMeta } from './meta.ts'

const key = (changeId: string): string => `whys:${changeId}`
const MOST = 5

// What the user said when they turned a change down: its next try keeps to it like to a rule.
export const whysOf = (db: Db, changeId: string): string[] =>
    JSON.parse(getMeta(db, key(changeId)) ?? '[]') as string[]

export function keepWhy(db: Db, changeId: string, said: string): void {
    const line = said.replace(/\s+/g, ' ').trim()
    if (!line) return
    const others = whysOf(db, changeId).filter((why) => why !== line)
    setMeta(db, key(changeId), JSON.stringify([...others, line].slice(-MOST)))
}

export function dropWhy(db: Db, changeId: string, said: string): void {
    const left = whysOf(db, changeId).filter((why) => why !== said)
    setMeta(db, key(changeId), left.length > 0 ? JSON.stringify(left) : null)
}

export const withWhys = <A extends { rules?: string[] }>(
    db: Db,
    app: A,
    changeId: string,
): A => {
    const whys = whysOf(db, changeId)
    return whys.length === 0 ?
            app
        :   { ...app, rules: [...new Set([...(app.rules ?? []), ...whys])] }
}
