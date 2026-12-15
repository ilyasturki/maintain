import { type FixEnv } from '../fix/env.ts'
import type { Phase } from '../daemon/types.ts'
import { loadGlobalSettings } from '../daemon/global.ts'
import { planApp } from '../daemon/scan-phase.ts'
import { isGloballyPaused } from '../core/meta.ts'
import { listApps } from '../core/registry.ts'
import { reviewPlan, reviewsToday } from './due.ts'
import { parkedUntil, runReview } from './run.ts'
import type { ReviewKind } from './types.ts'

export const reviewPhase: Phase = {
    name: 'review',
    async run({ db, ctx, home, configDir, detectors, stop }) {
        if (isGloballyPaused(db)) return { did: [] }
        const global = await loadGlobalSettings(ctx, configDir)
        const env: FixEnv = {
            db,
            ctx,
            home,
            configDir,
            detectors,
            claudeBin: process.env.MAINTAIN_CLAUDE_BIN,
        }
        const parked = parkedUntil(env)
        if (parked) return { did: [`parked until ${parked}`] }
        const now = ctx.now()
        const due: { appId: string; kind: ReviewKind; nextRun: string }[] = []
        const apps = listApps(db)
        for (const app of apps) {
            const plan = reviewPlan(
                db,
                await planApp(ctx, app, configDir, global, detectors),
                now,
            )
            for (const k of plan.kinds)
                if (k.due)
                    due.push({
                        appId: app.id,
                        kind: k.kind,
                        nextRun: k.nextRun,
                    })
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
            if (
                started >= global.review.maxPerTick
                || today >= global.review.maxPerDay
                || stop()
            )
                break
            const app = apps.find((a) => a.id === item.appId)
            if (!app) continue
            let line: string
            try {
                const outcome = await runReview(env, app, item.kind)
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
