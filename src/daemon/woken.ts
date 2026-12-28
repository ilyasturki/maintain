import type { Db } from '../core/db.ts'
import { getMeta, setMeta } from '../core/meta.ts'
import { listApps } from '../core/registry.ts'
import { DAY_MS, type GlobalSettings } from '../core/settings.ts'
import type { AppPlan } from './scan-phase.ts'

const DELIVERED = 'github_delivered_at'
const askedKey = (appId: string): string => `github_asked:${appId}`

// Resolves to the apps kept in these repositories.
export function askLooks(db: Db, repositories: string[], now: Date): string[] {
    const names = new Set(repositories.map((name) => name.toLowerCase()))
    const ids = listApps(db)
        .filter((app) => app.remote && names.has(app.remote.toLowerCase()))
        .map((app) => app.id)
    for (const id of ids) setMeta(db, askedKey(id), now.toISOString())
    return ids
}

export const setDelivered = (db: Db, at: Date | null): void =>
    setMeta(db, DELIVERED, at && at.toISOString())

// GitHub says when something moved, so asking it every few minutes finds nothing more.
export function paced(db: Db, global: GlobalSettings, plan: AppPlan): AppPlan {
    const slow = (settings: AppPlan['settings']) =>
        settings && getMeta(db, DELIVERED) && global.schedule.ci === undefined ?
            {
                ...settings,
                intervalMs: {
                    ...settings.intervalMs,
                    ci: Math.max(settings.intervalMs.ci, DAY_MS),
                },
            }
        :   settings
    return {
        ...plan,
        settings: slow(plan.settings),
        due: {
            ...plan.due,
            settings: slow(plan.due.settings),
            retryMs: plan.settings?.intervalMs.ci,
            askedAt: getMeta(db, askedKey(plan.app.id)),
        },
    }
}
