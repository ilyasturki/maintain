import type { Db } from './db.ts'
import { getMeta, setMeta } from './meta.ts'

// What was being sent online, for a stop before it is recorded to lose nothing.
export type Sending = {
    sha: string
    prUrl: string | null
    alone: boolean
    watch: boolean
}

export const TOO_LATE =
    'It is being sent online, or is there already. It is too late to stop it'

const key = (id: string): string => `sending:${id}`

export const sendingOf = (db: Db, id: string): Sending | null =>
    JSON.parse(getMeta(db, key(id)) ?? 'null') as Sending | null

export const keepSending = (db: Db, id: string, sending: Sending): void =>
    setMeta(db, key(id), JSON.stringify(sending))

export const dropSending = (db: Db, id: string): void =>
    setMeta(db, key(id), null)

// The same, for a query on findings.
export const IS_SENDING =
    "EXISTS (SELECT 1 FROM meta WHERE meta.key = 'sending:' || findings.id)"
