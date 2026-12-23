import { existsSync } from 'node:fs'
import { isCopy } from './copies.ts'
import type { Db } from './db.ts'
import { getMeta, setMeta } from './meta.ts'
import { type App, goneKey, ownFolder } from './registry.ts'

// `stops`: no copy of what is online exists, so nothing can be done without the folder.
export type Gone = { since: string; stops: boolean }

export function watchFolder(db: Db, home: string, app: App, now: Date): void {
    const folder =
        ownFolder(db, app.id) ?? (isCopy(home, app.path) ? null : app.path)
    const gone = folder !== null && !existsSync(folder)
    const key = goneKey(app.id)
    if (!gone) setMeta(db, key, null)
    else if (!getMeta(db, key)) setMeta(db, key, now.toISOString())
}

export function folderGone(db: Db, appId: string): Gone | null {
    const since = getMeta(db, goneKey(appId))
    return since ? { since, stops: ownFolder(db, appId) === null } : null
}
