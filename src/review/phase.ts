import { type Phase, fixEnvOf } from '../daemon/types.ts'
import { loadGlobalSettings } from '../daemon/global.ts'
import { planApp } from '../daemon/scan-phase.ts'
import { isGloballyPaused } from '../core/meta.ts'
import { listApps } from '../core/registry.ts'
import { overShare } from '../core/allowance.ts'
import { reviewPlan, reviewsToday } from './due.ts'
import { parkedUntil, runReview } from './run.ts'
import type { KindSchedule } from './schedule.ts'

export const reviewPhase: Phase = {
    name: 'review',
    async run(tick) {
        const { db, ctx, configDir, detectors, stop } = tick
        if (isGloballyPaused(db)) return { did: [] }
        const global = await loadGlobalSettings(ctx, configDir)
        const env = fixEnvOf(tick)
        const parked = parkedUntil(env)
        if (parked) return { did: [`parked until ${parked}`] }
        const now = ctx.now()
        const due: (KindSchedule & { appId: string })[] = []
        const apps = listApps(db).filter(
            (app) => !tick.app || app.id === tick.app,
        )
        for (const app of apps) {
            const plan = reviewPlan(
                db,
                await planApp(ctx, app, configDir, global, detectors),
                now,
            )
            for (const k of plan.kinds)
                if (k.due) due.push({ ...k, appId: app.id })
        }
        due.sort(
            (a, b) =>
                a.nextRun.localeCompare(b.nextRun)
                || a.appId.localeCompare(b.appId),
        )
        const did: string[] = []
        let started = 0
        let today = reviewsToday(db, now)
        for (const item of due) {
            if (started >= global.review.maxPerTick || stop()) break
            const app = apps.find((a) => a.id === item.appId)
            if (!app) continue
            // A job's first look never waits for another app's daily turn.
            const first = app.focus !== null && item.lastRun === null
            if (!first && today >= global.review.maxPerDay) continue
            if (app.focus && overShare(db, app.id, ctx.now())) {
                did.push(`${app.id}: it has used its share of the week`)
                continue
            }
            let line: string
            try {
                const outcome = await runReview(env, app, item.kind, {
                    since: item.since,
                })
                if (outcome.status === 'unchanged') continue
                if (outcome.status === 'refused') {
                    did.push(
                        `${app.id}: ${item.kind} refused, ${outcome.reason}`,
                    )
                    if (/budget/.test(outcome.reason ?? '')) break
                    continue
                }
                started++
                today++
                line = `${app.id}: ${item.kind} ${outcome.status}, ${outcome.kept} kept, ${outcome.dropped} dropped`
                did.push(line)
                if (outcome.status === 'limited') break
            } catch (error) {
                started++
                today++
                did.push(
                    `${app.id}: ${item.kind} error, ${error instanceof Error ? error.message : String(error)}`,
                )
            }
        }
        return { did }
    },
}
