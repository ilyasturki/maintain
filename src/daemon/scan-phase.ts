import { isCopy } from '../core/copies.ts'
import type { Ctx } from '../core/ctx.ts'
import type { Db } from '../core/db.ts'
import type { Detector } from '../core/detector.ts'
import { ConfigError } from '../core/errors.ts'
import { resolvePolicy } from '../core/policy.ts'
import { type App, listApps } from '../core/registry.ts'
import { adopt, onlineState, refreshApp } from '../core/online.ts'
import { scan } from '../core/scan.ts'
import {
    type Effective,
    type GlobalSettings,
    detectorEnabled,
    loadAppSettings,
} from '../core/settings.ts'
import { WATCHERS, type Watcher } from '../core/types.ts'
import { reviewRows } from '../review/due.ts'
import { recordConfigState, recordOverreach } from './config-check.ts'
import { loadGlobalSettings } from './global.ts'
import { type DueApp, type DueRow, type RunRow, computeDue } from './due.ts'
import type { Phase } from './types.ts'

export function withoutNix(ctx: Ctx): Ctx {
    return {
        ...ctx,
        exec(cmd, args, opts) {
            if (cmd === 'nix' || cmd.endsWith('/nix'))
                return Promise.reject(
                    new Error('nix is too heavy to run in the scan phase'),
                )
            return ctx.exec(cmd, args, opts)
        },
    }
}

export function recentRuns(db: Db, appId: string): RunRow[] {
    return db
        .query<
            {
                id: number
                appId: string
                watcher: Watcher
                detector: string
                startedAt: string
                ok: number | null
            },
            [string]
        >(
            `SELECT id, app_id AS appId, watcher, detector, started_at AS startedAt, ok
             FROM runs WHERE app_id = ? ORDER BY id DESC LIMIT 500`,
        )
        .all(appId)
        .toReversed()
        .map((row) => ({ ...row, ok: row.ok === 1 }))
}

export type AppPlan = {
    app: App
    due: DueApp
    settings: Effective | null
    overreach: string[]
}

// A watcher whose every detector is switched off counts as off.
export function dueAppFor(
    app: App,
    tier: App['tier'],
    settings: Effective | null,
    configError: string | null,
    detectors: Detector[],
): DueApp {
    const applicable = detectors.filter((d) => d.applies(app))
    const watchers = WATCHERS.filter((w) =>
        applicable.some((d) => d.watcher === w),
    )
    let effectiveSettings = settings
    if (settings) {
        effectiveSettings = {
            ...settings,
            watcherOn: { ...settings.watcherOn },
        }
        for (const watcher of watchers) {
            const any = applicable.some(
                (d) => d.watcher === watcher && detectorEnabled(settings, d),
            )
            if (!any) effectiveSettings.watcherOn[watcher] = false
        }
    }
    return {
        id: app.id,
        tier,
        paused: app.paused,
        configError,
        settings: effectiveSettings,
        watchers,
    }
}

async function liveDetectors(
    ctx: Ctx,
    app: App,
    configDir: string,
    detectors: Detector[],
): Promise<Detector[]> {
    const withDir = { ...ctx, configDir }
    const live: Detector[] = []
    for (const detector of detectors)
        if (!detector.active || (await detector.active(app, withDir)))
            live.push(detector)
    return live
}

export async function planApp(
    ctx: Ctx,
    app: App,
    configDir: string,
    global: GlobalSettings,
    detectors: Detector[],
): Promise<AppPlan> {
    try {
        const { tier, overreach } = await resolvePolicy(ctx, app, configDir)
        const settings = await loadAppSettings(ctx, app, global)
        return {
            app,
            settings,
            overreach: [...overreach, ...settings.overreach],
            due: dueAppFor(
                app,
                tier,
                settings,
                null,
                await liveDetectors(ctx, app, configDir, detectors),
            ),
        }
    } catch (error) {
        if (!(error instanceof ConfigError)) throw error
        return {
            app,
            settings: null,
            overreach: [],
            due: dueAppFor(app, app.tier, null, error.message, detectors),
        }
    }
}

export async function dueRows(
    db: Db,
    ctx: Ctx,
    configDir: string,
    detectors: Detector[],
): Promise<{ plans: AppPlan[]; rows: DueRow[] }> {
    const global = await loadGlobalSettings(ctx, configDir)
    const plans: AppPlan[] = []
    const rows: DueRow[] = []
    for (const app of listApps(db)) {
        const plan = await planApp(ctx, app, configDir, global, detectors)
        plans.push(plan)
        rows.push(
            ...computeDue({
                apps: [plan.due],
                runs: recentRuns(db, app.id),
                now: ctx.now(),
            }),
        )
    }
    rows.push(...reviewRows(db, plans, ctx.now()))
    return { plans, rows }
}

export const scanPhase: Phase = {
    name: 'scan',
    async run({ db, ctx, home, configDir, detectors, stop, lookNow }) {
        const global = await loadGlobalSettings(ctx, configDir)
        const did: string[] = []
        const guarded = withoutNix({ ...ctx, configDir, scheduled: true })
        for (const listed of listApps(db)) {
            if (stop()) break
            // Switched before its settings are read: those are read as online too.
            const app = await adopt(db, ctx, home, listed)
            if (!app) continue
            const lost = onlineState(db, app.id)
            const tryAgain =
                lost?.problem && (lost.retryAt ?? '') <= ctx.now().toISOString()
            if (tryAgain) await refreshApp(db, ctx, app)
            const plan = await planApp(ctx, app, configDir, global, detectors)
            await recordConfigState(db, ctx, app, plan.due.configError)
            await recordOverreach(db, ctx, app, plan.overreach)
            if (plan.due.configError) {
                did.push(`${app.id}: skipped, ${plan.due.configError}`)
                continue
            }
            const dueNow = computeDue({
                apps: [plan.due],
                runs: recentRuns(db, app.id),
                now: ctx.now(),
            }).filter((row) => row.due || (lookNow && row.nextRun !== null))
            // A copy that cannot be brought up to date waits for its retry; the last one is looked at.
            if (dueNow.length > 0 && !lost?.problem && isCopy(home, app.path))
                await refreshApp(db, ctx, app)
            for (const row of dueNow) {
                if (stop()) break
                const enabled = detectors.filter(
                    (d) =>
                        d.watcher === row.watcher
                        && plan.settings
                        && detectorEnabled(plan.settings, d),
                )
                const runs = await scan(db, guarded, [app], {
                    detectors: enabled,
                    watchers: [row.watcher],
                    home,
                    refreshed: true,
                })
                const failed = runs.filter((r) => !r.ok).length
                did.push(
                    `${app.id}: ${row.watcher} ${runs.length} run${runs.length === 1 ? '' : 's'}`
                        + (failed > 0 ? `, ${failed} failed` : ''),
                )
            }
        }
        return { did }
    },
}
