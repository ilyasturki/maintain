import type { Ctx } from '../core/ctx.ts'
import type { Db } from '../core/db.ts'
import type { Detector } from '../core/detector.ts'
import { type App, listApps } from '../core/registry.ts'
import { detectorEnabled, effective } from '../core/settings.ts'
import { ACTIVE_STATES, WATCHERS, type Watcher } from '../core/types.ts'
import { REVIEW_KINDS } from '../review/types.ts'
import { loadGlobalSettings } from './global.ts'
import { planApp } from './scan-phase.ts'
import { paced } from './woken.ts'

export type WatcherRow = {
    watcher: Watcher
    state: string
    everyMinutes: number
    lastRun: string | null
    open: number
}

export type DetectorRow = {
    id: string
    watcher: Watcher
    state: string
    lastRun: string | null
    open: number
}

function stateOf(off: number, total: number): string {
    if (total === 0) return off === 0 ? 'on' : 'off'
    if (off === 0) return 'on'
    return off === total ? 'off' : `off for ${off} of ${total} apps`
}

function lastRun(
    db: Db,
    column: 'watcher' | 'detector',
    value: string,
    appId?: string,
): string | null {
    return (
        db
            .query<{ at: string | null }, string[]>(
                `SELECT MAX(started_at) AS at FROM runs WHERE ${column} = ? ${appId ? 'AND app_id = ?' : ''}`,
            )
            .get(value, ...(appId ? [appId] : []))?.at ?? null
    )
}

function openCount(
    db: Db,
    column: 'watcher' | 'detector',
    value: string,
    appId?: string,
): number {
    const marks = ACTIVE_STATES.map(() => '?').join(', ')
    return (
        db
            .query<{ n: number }, string[]>(
                `SELECT COUNT(*) AS n FROM findings WHERE ${column} = ? AND state IN (${marks}) ${appId ? 'AND app_id = ?' : ''}`,
            )
            .get(value, ...ACTIVE_STATES, ...(appId ? [appId] : []))?.n ?? 0
    )
}

export async function listWatchers(
    db: Db,
    ctx: Ctx,
    configDir: string,
    detectors: Detector[],
    only?: App,
): Promise<{ watchers: WatcherRow[]; detectors: DetectorRow[] }> {
    const global = await loadGlobalSettings(ctx, configDir)
    const base = effective(global)
    const apps = only ? [only] : listApps(db)
    const plans = []
    for (const app of apps)
        plans.push(
            paced(
                db,
                global,
                await planApp(ctx, app, configDir, global, detectors),
            ),
        )
    const settings = plans.flatMap((p) => (p.settings ? [p.settings] : []))
    const appId = only?.id
    const reviewRun = (kind?: string): string | null =>
        db
            .query<
                { at: string | null },
                [string | null, string | null, string | null, string | null]
            >(
                `SELECT MAX(started_at) AS at FROM reviews
                 WHERE status IN ('ok', 'failed') AND (? IS NULL OR app_id = ?) AND (? IS NULL OR kind = ?)`,
            )
            .get(appId ?? null, appId ?? null, kind ?? null, kind ?? null)?.at
        ?? null
    const reviewState = (): string => {
        const off = settings.filter((s) => !s.watcherOn.review).length
        return (
            settings.length === 0 ?
                base.watcherOn.review ?
                    'on'
                :   'off'
            :   stateOf(off, settings.length)
        )
    }
    const rows = {
        watchers: WATCHERS.map((watcher) => {
            const off = settings.filter((s) => !s.watcherOn[watcher]).length
            const hasDetector = detectors.some((d) => d.watcher === watcher)
            return {
                watcher,
                state:
                    !hasDetector ? 'no detector yet'
                    : settings.length === 0 ?
                        base.watcherOn[watcher] ?
                            'on'
                        :   'off'
                    :   stateOf(off, settings.length),
                everyMinutes: Math.round(
                    (settings[0] ?? base).intervalMs[watcher] / 60_000,
                ),
                lastRun:
                    watcher === 'review' ? reviewRun() : (
                        lastRun(db, 'watcher', watcher, appId)
                    ),
                open: openCount(db, 'watcher', watcher, appId),
            }
        }),
        detectors: detectors.map((detector) => {
            const off = settings.filter(
                (s) => !detectorEnabled(s, detector),
            ).length
            return {
                id: detector.id,
                watcher: detector.watcher,
                state:
                    settings.length === 0 ?
                        detectorEnabled(base, detector) ? 'on'
                        :   'off'
                    :   stateOf(off, settings.length),
                lastRun: lastRun(db, 'detector', detector.id, appId),
                open: openCount(db, 'detector', detector.id, appId),
            }
        }),
    }
    for (const kind of REVIEW_KINDS)
        rows.detectors.push({
            id: `review/${kind}`,
            watcher: 'review',
            state: reviewState(),
            lastRun: reviewRun(kind),
            open: openCount(db, 'detector', `review/${kind}`, appId),
        })
    return rows
}
