import type { Db } from '../core/db.ts'
import { getMeta, setMeta } from '../core/meta.ts'
import { listApps } from '../core/registry.ts'

const idKey = (appId: string): string => `baseline:${appId}`
const atKey = (appId: string): string => `baselined_at:${appId}`

export function markBaselines(db: Db, now: Date): string[] {
    const fresh: string[] = []
    const last =
        db
            .query<{ id: number | null }, []>(
                'SELECT MAX(id) AS id FROM events',
            )
            .get()?.id ?? 0
    for (const app of listApps(db)) {
        if (getMeta(db, idKey(app.id)) !== null) continue
        setMeta(db, idKey(app.id), String(last))
        setMeta(db, atKey(app.id), now.toISOString())
        fresh.push(app.id)
    }
    return fresh
}

export function baselineOf(db: Db, appId: string | null): number {
    if (appId === null) return 0
    return Number(getMeta(db, idKey(appId)) ?? 0)
}

export function newlyWatched(db: Db, sinceIso: string | null): string[] {
    return listApps(db)
        .filter((app) => {
            const at = getMeta(db, atKey(app.id))
            return at !== null && (sinceIso === null || at > sinceIso)
        })
        .map((app) => app.id)
}
