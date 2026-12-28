import type { Db } from '../core/db.ts'
import { getMeta, setMeta } from '../core/meta.ts'
import { listApps } from '../core/registry.ts'
import { DAY_MS, type GlobalSettings } from '../core/settings.ts'
import type { AppPlan } from './scan-phase.ts'

const TOLD_OF = 'github_told_of'
const askedKey = (appId: string): string => `github_asked:${appId}`

export function askLooks(db: Db, repositories: string[], now: Date): string[] {
    const names = new Set(repositories.map((name) => name.toLowerCase()))
    const ids = listApps(db)
        .filter((app) => app.remote && names.has(app.remote.toLowerCase()))
        .map((app) => app.id)
    for (const id of ids) setMeta(db, askedKey(id), now.toISOString())
    return ids
}

// The account whose repositories GitHub tells of.
export const setToldOf = (db: Db, account: string | null): void =>
    setMeta(db, TOLD_OF, account)

export function paced(db: Db, global: GlobalSettings, plan: AppPlan): AppPlan {
    const account = getMeta(db, TOLD_OF)?.toLowerCase()
    const isTold =
        account !== undefined
        && plan.app.remote?.toLowerCase().startsWith(`${account}/`)
    const slow = (settings: AppPlan['settings']) =>
        settings && isTold && global.schedule.ci === undefined ?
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
