import { ConfigError } from '../core/errors.ts'
import { isGloballyPaused } from '../core/meta.ts'
import { listApps } from '../core/registry.ts'
import { loadAppSettings } from '../core/settings.ts'
import { loadGlobalSettings } from '../daemon/global.ts'
import type { Phase } from '../daemon/types.ts'
import type { FixEnv } from '../fix/env.ts'
import { parkedUntil } from '../review/run.ts'
import { type JobPlan, planJobs } from './due.ts'
import { loadJobs } from './load.ts'
import { runJob } from './run.ts'

const MAX_PER_TICK = 6

export const jobsPhase: Phase = {
    name: 'jobs',
    async run({ db, ctx, home, configDir, detectors, stop }) {
        if (isGloballyPaused(db)) return { did: [] }
        const settings = await loadGlobalSettings(ctx, configDir)
        if (settings.watchers.jobs === false) return { did: [] }
        const env: FixEnv = {
            db,
            ctx,
            home,
            configDir,
            detectors,
            claudeBin: process.env.MAINTAIN_CLAUDE_BIN,
        }
        const apps = listApps(db)
        const loaded = await loadJobs(ctx, db, configDir, apps)
        const did: string[] = loaded.errors.map((e) => e.message)
        const now = ctx.now()
        const due = planJobs(db, loaded.jobs, apps, now)
            .filter((plan) => plan.due)
            .toSorted(
                (a, b) =>
                    (a.next?.getTime() ?? 0) - (b.next?.getTime() ?? 0)
                    || a.loaded.job.name.localeCompare(b.loaded.job.name)
                    || a.app.id.localeCompare(b.app.id),
            )
        const parked = parkedUntil(env)
        const enabled = new Map<string, boolean>()
        const appEnabled = async (plan: JobPlan): Promise<boolean> => {
            const known = enabled.get(plan.app.id)
            if (known !== undefined) return known
            let on: boolean
            try {
                on = (await loadAppSettings(ctx, plan.app, settings)).watcherOn
                    .jobs
            } catch (error) {
                if (!(error instanceof ConfigError)) throw error
                on = false
            }
            enabled.set(plan.app.id, on)
            return on
        }
        let started = 0
        for (const plan of due) {
            if (started >= MAX_PER_TICK || stop()) break
            if (!(await appEnabled(plan))) continue
            const { job } = plan.loaded
            if (job.kind === 'agent' && parked) {
                did.push(`${plan.app.id}: ${job.name} parked until ${parked}`)
                continue
            }
            try {
                const outcome = await runJob(env, plan.loaded, plan.app)
                if (outcome.status === 'refused') {
                    did.push(
                        `${plan.app.id}: ${job.name} refused, ${outcome.reason}`,
                    )
                    continue
                }
                started++
                did.push(
                    `${plan.app.id}: ${job.name} ${outcome.status}, ${outcome.found} found`
                        + (outcome.dropped ?
                            `, ${outcome.dropped} dropped`
                        :   ''),
                )
            } catch (error) {
                started++
                did.push(
                    `${plan.app.id}: ${job.name} error, ${error instanceof Error ? error.message : String(error)}`,
                )
            }
        }
        return { did }
    },
}
