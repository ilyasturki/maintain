import type { Db } from './db.ts'
import { getMeta, setMeta } from './meta.ts'

export type Written = {
    title?: string
    body?: string
    what?: string
    ifNo?: string
    advice?: string
}

const key = (changeId: string): string => `says:${changeId}`

// What the AI wrote for the person about the try that made the change.
export function keepSays(
    db: Db,
    changeId: string,
    attempt: number,
    said: Written | undefined,
): void {
    setMeta(db, key(changeId), said ? JSON.stringify({ attempt, said }) : null)
}

export function writtenSays(
    db: Db,
    changeId: string,
    attempt: number,
): Written | null {
    const kept = JSON.parse(getMeta(db, key(changeId)) ?? 'null') as {
        attempt: number
        said: Written
    } | null
    return kept?.attempt === attempt ? kept.said : null
}
