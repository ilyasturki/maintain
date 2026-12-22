import { isGloballyPaused, setMeta } from '../core/meta.ts'
import { cleanOld } from './cleanup.ts'
import { loadGlobalSettings } from './global.ts'
import { acquireLock, lockPath } from './lock.ts'
import { PHASES } from './phases.ts'
import type { Phase, PhaseReport, TickEnv, TickReport } from './types.ts'

export async function runTick(
    env: TickEnv,
    phasesToRun: Phase[] = PHASES,
): Promise<TickReport> {
    const { db, ctx } = env
    const lock = acquireLock(lockPath(env.home), ctx.now())
    if (!lock) return { status: 'locked' }
    try {
        const { load1, cpus } = env.load()
        setMeta(db, 'last_tick', ctx.now().toISOString())
        if (load1 > cpus) return { status: 'busy', load1, cpus }
        let cleaned = 0
        if (!isGloballyPaused(db))
            try {
                const { retentionDays } = await loadGlobalSettings(
                    ctx,
                    env.configDir,
                )
                cleaned = cleanOld(env.home, retentionDays, ctx.now())
            } catch (error) {
                ctx.log('warn', `cleanup: ${String(error)}`)
            }
        const phases: PhaseReport[] = []
        for (const phase of phasesToRun) {
            if (env.stop()) break
            if (isGloballyPaused(db)) {
                phases.push({
                    name: phase.name,
                    skipped: 'paused',
                    did: [],
                    error: null,
                })
                continue
            }
            try {
                const result = await phase.run(env)
                phases.push({
                    name: phase.name,
                    skipped: null,
                    did: result.did,
                    error: null,
                })
            } catch (error) {
                const message =
                    error instanceof Error ? error.message : String(error)
                ctx.log('error', `${phase.name}: ${message}`)
                phases.push({
                    name: phase.name,
                    skipped: null,
                    did: [],
                    error: message,
                })
            }
        }
        return { status: 'ran', phases, cleaned }
    } finally {
        lock.release()
    }
}

export function describeTick(report: TickReport): string[] {
    if (report.status === 'locked')
        return ['another tick is running: nothing to do']
    if (report.status === 'busy')
        return [
            `machine busy (load ${report.load1.toFixed(1)} on ${report.cpus} cpus): waiting for the next tick`,
        ]
    const lines: string[] = []
    if (report.cleaned > 0)
        lines.push(`removed ${report.cleaned} old clones or logs`)
    for (const phase of report.phases) {
        if (phase.error) lines.push(`${phase.name}: failed: ${phase.error}`)
        else if (phase.skipped)
            lines.push(`${phase.name}: skipped (${phase.skipped})`)
        else lines.push(...phase.did.map((d) => `${phase.name}: ${d}`))
    }
    return lines
}
