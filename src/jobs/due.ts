import type { Db } from '../core/db.ts'
import { MINUTE_MS } from '../core/settings.ts'
import type { App } from '../core/registry.ts'
import type { LoadedJob } from './load.ts'
import { getState } from './store.ts'
import type { Job } from './types.ts'

const BACKOFF_START_MS = 30 * MINUTE_MS
const REFUSED_RETRY_MS = 60 * MINUTE_MS

export function nextRunAt(
    job: Job,
    last: {
        lastRun: string | null
        lastStatus: string | null
        failures: number
    } | null,
    now: Date,
): Date {
    if (!last?.lastRun) return now
    const at = Date.parse(last.lastRun)
    if (last.lastStatus === 'refused')
        return new Date(at + Math.min(job.every, REFUSED_RETRY_MS))
    if (last.lastStatus === 'broken')
        return new Date(
            at
                + Math.min(
                    job.every,
                    BACKOFF_START_MS * 2 ** Math.max(0, last.failures - 1),
                ),
        )
    return new Date(at + job.every)
}

export type JobPlan = {
    loaded: LoadedJob
    app: App
    due: boolean
    next: Date | null
    skipped: string | null
}

export function planJobs(
    db: Db,
    jobs: LoadedJob[],
    apps: App[],
    now: Date,
): JobPlan[] {
    const plans: JobPlan[] = []
    for (const loaded of jobs)
        for (const appId of loaded.appIds) {
            const app = apps.find((a) => a.id === appId)
            if (!app) continue
            const state = getState(db, loaded.job.name, appId)
            const skipped =
                loaded.trust === 'untrusted' ? 'waits until you trust it'
                : loaded.trust === 'changed' ? 'changed since you trusted it'
                : state?.disabled ? 'switched off after 3 failures'
                : app.paused ? 'the app is paused'
                : app.tier === 'archived' ? 'the app is archived'
                : null
            const next = skipped ? null : nextRunAt(loaded.job, state, now)
            plans.push({
                loaded,
                app,
                due: next !== null && next.getTime() <= now.getTime(),
                next,
                skipped,
            })
        }
    return plans
}
