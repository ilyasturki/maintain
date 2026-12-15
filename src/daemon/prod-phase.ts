import { ConfigError } from '../core/errors.ts'
import { recordEvent } from '../core/events.ts'
import { loadProdConfig } from '../core/prod-config.ts'
import { listApps } from '../core/registry.ts'
import { scan } from '../core/scan.ts'
import { detectorEnabled } from '../core/settings.ts'
import { ACTIVE_STATES } from '../core/types.ts'
import {
    VERIFY_GAP_MS,
    readState,
    writeState,
} from '../detectors/prod/state.ts'
import { loadGlobalSettings } from './global.ts'
import { planApp, withoutNix } from './scan-phase.ts'
import type { Phase } from './types.ts'

export const prodPhase: Phase = {
    name: 'prod',
    async run({ db, ctx: base, configDir, detectors, stop }) {
        const ctx = { ...base, configDir }
        const global = await loadGlobalSettings(ctx, configDir)
        const did: string[] = []
        for (const app of listApps(db)) {
            if (stop()) break
            if (app.paused) continue
            const plan = await planApp(ctx, app, configDir, global, detectors)
            if (!plan.settings || !plan.due.watchers.includes('prod')) continue
            if (!plan.settings.watcherOn.prod) continue
            try {
                if (!(await loadProdConfig(ctx, app, configDir))) continue
            } catch (error) {
                if (error instanceof ConfigError) continue
                throw error
            }
            const state = await readState(ctx, app.id)
            const now = ctx.now()
            const drained = state.pending.splice(0)
            for (const event of drained) {
                const { from, to } = event.detail
                recordEvent(db, {
                    ts: now.toISOString(),
                    appId: app.id,
                    findingId: null,
                    actor: 'watcher',
                    action: event.action,
                    detail: {
                        ...event.detail,
                        text: `deploy of ${app.id} detected: ${from} → ${to}`,
                    },
                })
                did.push(`${app.id}: deploy detected, ${from} → ${to}`)
            }
            if (drained.length > 0) await writeState(ctx, app.id, state)
            const verify = state.verify
            if (verify && Date.parse(verify.nextAt) <= now.getTime()) {
                const enabled = detectors.filter(
                    (d) =>
                        d.watcher === 'prod'
                        && d.id !== 'prod/down'
                        && detectorEnabled(plan.settings!, d),
                )
                await scan(db, withoutNix(ctx), [app], {
                    detectors: enabled,
                    watchers: ['prod'],
                })
                const fresh = await readState(ctx, app.id)
                const left = verify.left - 1
                if (left > 0)
                    fresh.verify = {
                        ...verify,
                        left,
                        nextAt: new Date(
                            ctx.now().getTime() + VERIFY_GAP_MS,
                        ).toISOString(),
                    }
                else {
                    fresh.verify = null
                    const marks = ACTIVE_STATES.map(() => '?').join(', ')
                    const open =
                        db
                            .query<{ n: number }, string[]>(
                                `SELECT COUNT(*) AS n FROM findings WHERE app_id = ? AND detector IN ('prod/down', 'prod/content', 'prod/assets') AND state IN (${marks})`,
                            )
                            .get(app.id, ...ACTIVE_STATES)?.n ?? 0
                    const told =
                        db
                            .query<{ n: number }, [string, string, string]>(
                                `SELECT COUNT(*) AS n FROM events WHERE app_id = ? AND action = 'deploy_verified' AND ts >= ? AND json_extract(detail, '$.version') = ?`,
                            )
                            .get(
                                app.id,
                                new Date(
                                    now.getTime() - 3_600_000,
                                ).toISOString(),
                                verify.to,
                            )?.n ?? 0
                    if (open === 0 && told > 0)
                        did.push(
                            `${app.id}: deploy already verified (${verify.to})`,
                        )
                    else if (open === 0) {
                        recordEvent(db, {
                            ts: ctx.now().toISOString(),
                            appId: app.id,
                            findingId: null,
                            actor: 'watcher',
                            action: 'deploy_verified',
                            detail: {
                                version: verify.to,
                                text: `deploy of ${app.id} verified`,
                            },
                        })
                        did.push(`${app.id}: deploy verified (${verify.to})`)
                    } else
                        did.push(
                            `${app.id}: deploy checked, ${open} finding${open === 1 ? '' : 's'} left open`,
                        )
                }
                await writeState(ctx, app.id, fresh)
            }
        }
        return { did }
    },
}
