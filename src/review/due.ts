import type { Db } from '../core/db.ts'
import type { DueReason, DueRow } from '../daemon/due.ts'
import type { AppPlan } from '../daemon/scan-phase.ts'
import { DAY_MS } from '../core/settings.ts'
import { type KindSchedule, appSchedule } from './schedule.ts'

export type ReviewPlan = {
    appId: string
    blocked: { reason: DueReason; detail: string } | null
    kinds: KindSchedule[]
}

export function reviewPlan(db: Db, plan: AppPlan, now: Date): ReviewPlan {
    const { app, due, settings } = plan
    const base = { appId: app.id }
    if (due.configError)
        return {
            ...base,
            kinds: [],
            blocked: { reason: 'config invalid', detail: due.configError },
        }
    if (app.paused)
        return {
            ...base,
            kinds: [],
            blocked: { reason: 'app paused', detail: 'paused' },
        }
    if (due.tier !== 'prod' && due.tier !== 'side')
        return {
            ...base,
            kinds: [],
            blocked: {
                reason: 'archived',
                detail: 'reviews run only for prod and side apps',
            },
        }
    if (!settings?.watcherOn.review)
        return {
            ...base,
            kinds: [],
            blocked: {
                reason: 'watcher off',
                detail: 'review is switched off',
            },
        }
    return {
        ...base,
        blocked: null,
        kinds: appSchedule(db, app.id, now, settings.intervalMs.review),
    }
}

export function reviewRow(plan: ReviewPlan): DueRow {
    if (plan.blocked)
        return {
            appId: plan.appId,
            watcher: 'review',
            lastRun: null,
            nextRun: null,
            due: false,
            reason: plan.blocked.reason,
            failures: 0,
            detail: plan.blocked.detail,
        }
    const ran = plan.kinds.flatMap((k) => (k.lastRun ? [k.lastRun] : []))
    const dueKinds = plan.kinds.filter((k) => k.due)
    const next = plan.kinds.map((k) => k.nextRun).toSorted()[0] ?? null
    const never = ran.length === 0
    return {
        appId: plan.appId,
        watcher: 'review',
        lastRun: ran.toSorted().at(-1) ?? null,
        nextRun: next,
        due: dueKinds.length > 0,
        reason:
            dueKinds.length === 0 ? 'scheduled'
            : never ? 'never run'
            : 'due',
        failures: 0,
        detail:
            dueKinds.length > 0 ?
                `${dueKinds.map((k) => k.kind).join(', ')} due`
            :   `every ${Math.round((Date.parse(next ?? '') - Date.parse(ran.toSorted().at(-1) ?? '')) / DAY_MS) || 30} days, per kind`,
    }
}

export function reviewRows(db: Db, plans: AppPlan[], now: Date): DueRow[] {
    return plans.map((plan) => reviewRow(reviewPlan(db, plan, now)))
}
