import type { Db } from '../core/db.ts'
import type { DueReason, DueRow } from '../daemon/due.ts'
import type { AppPlan } from '../daemon/scan-phase.ts'
import { DAY_MS } from '../core/settings.ts'
import {
    type KindSchedule,
    jobSchedule,
    kindSchedule,
    kindsFor,
    reviewAnchor,
} from './schedule.ts'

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
    if (!app.focus && due.tier !== 'prod' && due.tier !== 'side')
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
    const kinds = kindsFor(app.focus)
    if (kinds.length === 0)
        return {
            ...base,
            kinds: [],
            blocked: {
                reason: 'watcher off',
                detail: 'this job needs no reading of the code',
            },
        }
    const first = { anchor: reviewAnchor(db, now), tier: due.tier }
    return {
        ...base,
        blocked: null,
        kinds: kinds.map((kind) =>
            app.focus ?
                jobSchedule(db, app.id, kind, now)
            :   kindSchedule(
                    db,
                    app.id,
                    kind,
                    now,
                    settings.intervalMs.review,
                    first,
                ),
        ),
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

export type PlannedReview = { appId: string; kind: string; date: string }

export function reviewsToday(db: Db, now: Date): number {
    return (
        db
            .query<{ n: number }, [string]>(
                'SELECT COUNT(*) AS n FROM reviews WHERE started_at >= ?',
            )
            .get(new Date(now.getTime() - DAY_MS).toISOString())?.n ?? 0
    )
}

export function planNext(
    db: Db,
    plans: ReviewPlan[],
    now: Date,
    maxPerDay: number,
    count = 10,
): PlannedReview[] {
    const entries = plans
        .flatMap((plan) =>
            plan.kinds.map((k) => ({
                appId: plan.appId,
                kind: k.kind,
                at: Math.max(Date.parse(k.nextRun), now.getTime()),
            })),
        )
        .toSorted(
            (a, b) =>
                a.at - b.at
                || a.appId.localeCompare(b.appId)
                || a.kind.localeCompare(b.kind),
        )
    const used = new Map<number, number>()
    const today = Math.floor(now.getTime() / DAY_MS)
    used.set(today, reviewsToday(db, now))
    const out: PlannedReview[] = []
    for (const entry of entries) {
        let day = Math.max(Math.floor(entry.at / DAY_MS), today)
        while ((used.get(day) ?? 0) >= maxPerDay) day++
        used.set(day, (used.get(day) ?? 0) + 1)
        out.push({
            appId: entry.appId,
            kind: entry.kind,
            date: new Date(
                day === Math.floor(entry.at / DAY_MS) ? entry.at : day * DAY_MS,
            ).toISOString(),
        })
    }
    return out.toSorted((a, b) => a.date.localeCompare(b.date)).slice(0, count)
}
