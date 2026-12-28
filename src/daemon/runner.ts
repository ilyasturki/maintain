import { IDLE_REFRESH_MS, tryRefresh } from '../agent/allowance.ts'
import { loadGlobalSettings } from './global.ts'
import { isGloballyPaused, setMeta } from '../core/meta.ts'
import { folderGone } from '../core/folder.ts'
import { onlineState } from '../core/online.ts'
import { type App, listApps } from '../core/registry.ts'
import { HAS_YES } from '../core/yes.ts'
import { isPaused } from '../fix/eligibility.ts'
import { describeQueue } from '../fix/phase.ts'
import { giveUpIntent } from '../fix/intents.ts'
import { processQueue } from '../fix/queue.ts'
import { restoreRepairs } from '../core/past.ts'
import { recoverChanges, recoverInterrupted } from '../fix/recover.ts'
import { jobsPhase } from '../jobs/phase.ts'
import { checkAgain, seeApps } from '../fix/starts.ts'
import { notifyPhase } from '../notify/phase.ts'
import { reviewPhase } from '../review/phase.ts'
import { prodPhase } from './prod-phase.ts'
import { scanPhase } from './scan-phase.ts'
import { describeTick, runTick } from './tick.ts'
import { type TickEnv, fixEnvOf } from './types.ts'

const SECOND = 1000
const MINUTE = 60 * SECOND
const MAX_SCAN_DELAY = 30 * MINUTE
const SEEN_AT_ONCE = 2

export const SCANS_WAITING_KEY = 'scans_waiting_since'

export type Level = 'info' | 'warn' | 'error'

export type RunnerOptions = {
    env: Omit<TickEnv, 'stop' | 'app'>
    signal: AbortSignal
    log(level: Level, line: string): void
    intervalMs?: number
    pollMs?: number
}

export type Runner = {
    nudge(appId?: string): void
    working(): string[]
    looking(): boolean
    workNow(): void
    stopped: Promise<void>
}

type Waiter = { wait(ms: number): Promise<void>; wake(): void }

function waiter(signal: AbortSignal): Waiter {
    let woken = false
    let finish: (() => void) | null = null
    const wake = (): void => {
        woken = true
        finish?.()
    }
    signal.addEventListener('abort', wake)
    return {
        wake,
        async wait(ms) {
            if (!woken && !signal.aborted)
                await new Promise<void>((resolve) => {
                    const timer = setTimeout(resolve, ms)
                    finish = () => {
                        clearTimeout(timer)
                        resolve()
                    }
                })
            finish = null
            woken = false
        },
    }
}

const message = (error: unknown): string =>
    error instanceof Error ? error.message : String(error)

export function startRunner(options: RunnerOptions): Runner {
    const { env, signal, log } = options
    const { db } = env
    const intervalMs = options.intervalMs ?? MINUTE
    const pollMs = options.pollMs ?? SECOND
    const working = new Map<
        string,
        { controller: AbortController; ordersOnly: boolean }
    >()
    const passes = new Set<Promise<void>>()
    const nextPass = new Map<string, number>()
    const again = new Set<string>()
    const said = new Map<string, string>()
    const work = waiter(signal)
    const scans = waiter(signal)
    const sights = waiter(signal)
    let asked = false
    let looking = false

    const hasOrders = (appId: string): boolean =>
        db
            .query(
                `SELECT 1 FROM findings f WHERE app_id = ?
                 AND (intent IN ('approve', 'reject', 'undo') OR (intent = 'fix' AND ${HAS_YES})) LIMIT 1`,
            )
            .get(appId) !== null

    const stopAsked = (appId: string): boolean =>
        db
            .query(
                `SELECT 1 FROM findings JOIN changes USING (id)
                 WHERE app_id = ? AND state = 'fixing' AND refused_at IS NOT NULL LIMIT 1`,
            )
            .get(appId) !== null

    // Resolves to whether something was done, so more may be waiting behind it.
    async function pass(app: App, stop: AbortSignal): Promise<boolean> {
        const tick: TickEnv = {
            ...env,
            app: app.id,
            stop: () => stop.aborted,
            fix: { ...env.fix, signal: stop },
        }
        const { ctx, ...fixEnv } = fixEnvOf(tick)
        const queue = await processQueue(ctx, {
            ...fixEnv,
            app: app.id,
            // Nothing is started while nothing can be sent.
            max: onlineState(db, app.id)?.problem ? 0 : 1,
        })
        // A shutdown fails what it interrupts: the intent stays for the next start.
        if (!stop.aborted)
            for (const result of queue.intents)
                giveUpIntent({ ...fixEnv, ctx }, result)
        const lines = describeQueue(queue)
        const worked = queue.attempts.some((a) =>
            ['merged', 'proposed', 'needs_you'].includes(a.status),
        )
        if (
            !worked
            && app.focus
            && !isPaused(db, app.id)
            && !folderGone(db, app.id)?.stops
        )
            for (const phase of [reviewPhase, jobsPhase]) {
                if (stop.aborted) break
                lines.push(...(await phase.run(tick)).did)
            }
        const line = lines.join('; ')
        if (line && line !== said.get(app.id)) log('info', `${app.id}: ${line}`)
        said.set(app.id, line)
        return worked
    }

    async function finish(app: App, stop: AbortSignal): Promise<void> {
        let worked = false
        try {
            worked = await pass(app, stop)
        } catch (error) {
            log('error', `${app.id}: ${message(error)}`)
        }
        const soon = again.delete(app.id) || worked
        nextPass.set(app.id, Date.now() + (soon ? 0 : intervalMs))
    }

    async function run(): Promise<void> {
        await Promise.all([workLoop(), scanLoop(), sightLoop()])
        setMeta(db, SCANS_WAITING_KEY, null)
    }

    function begin(app: App, ordersOnly: boolean): void {
        const controller = new AbortController()
        const stop = (): void => controller.abort()
        signal.addEventListener('abort', stop)
        working.set(app.id, { controller, ordersOnly })
        const running = finish(app, controller.signal).finally(() => {
            signal.removeEventListener('abort', stop)
            working.delete(app.id)
            passes.delete(running)
            work.wake()
            sights.wake()
        })
        passes.add(running)
    }

    const recoveryEnv = fixEnvOf({ ...env, stop: () => false })
    const tellRecovered = (count: number): void => {
        if (count > 0)
            log('info', `put ${count} interrupted changes back in line`)
    }

    async function workLoop(): Promise<void> {
        while (!signal.aborted) {
            try {
                tellRecovered(
                    recoverChanges(recoveryEnv, (id) => working.has(id)),
                )
                const apps = new Map(listApps(db).map((app) => [app.id, app]))
                for (const [id, entry] of working) {
                    const paused = isPaused(db, id) !== null
                    if (!paused) entry.ordersOnly = false
                    if (
                        !apps.has(id)
                        || (paused && !entry.ordersOnly)
                        || stopAsked(id)
                    )
                        entry.controller.abort()
                }
                const { appsAtOnce } = await loadGlobalSettings(
                    env.ctx,
                    env.configDir,
                )
                const turn = (app: App): number => nextPass.get(app.id) ?? 0
                const due = [...apps.values()]
                    .filter(
                        (app) =>
                            !working.has(app.id) && turn(app) <= Date.now(),
                    )
                    .toSorted((a, b) => turn(a) - turn(b))
                // The owner's orders on a paused app do not wait for a free place.
                for (const next of due)
                    if (isPaused(db, next.id) && hasOrders(next.id))
                        begin(next, true)
                for (const next of due
                    .filter((other) => !isPaused(db, other.id))
                    .slice(0, Math.max(0, appsAtOnce - working.size)))
                    begin(next, false)
            } catch (error) {
                log('error', `work: ${message(error)}`)
            }
            await work.wait(pollMs)
        }
        await Promise.all(passes)
    }

    async function scanLoop(): Promise<void> {
        let waitingSince: number | null = null
        while (!signal.aborted) {
            try {
                const { load1, cpus } = env.load()
                const now = env.ctx.now()
                waitingSince =
                    load1 > cpus ? (waitingSince ?? now.getTime()) : null
                const held =
                    waitingSince !== null
                    && now.getTime() - waitingSince < MAX_SCAN_DELAY
                setMeta(
                    db,
                    SCANS_WAITING_KEY,
                    held ?
                        new Date(waitingSince as number).toISOString()
                    :   null,
                )
                await tryRefresh(
                    fixEnvOf({ ...env, stop: () => signal.aborted }),
                    IDLE_REFRESH_MS,
                )
                const lookNow = asked && !held
                if (lookNow) asked = false
                looking = true
                const report = await runTick(
                    {
                        ...env,
                        lookNow,
                        stop: () => signal.aborted,
                        load: () => ({ load1: 0, cpus: 1 }),
                    },
                    held ? [notifyPhase] : [scanPhase, prodPhase, notifyPhase],
                )
                if (lookNow && report.status !== 'ran') asked = true
                if (!held) waitingSince = null
                const lines = describeTick(report)
                if (
                    report.status === 'ran'
                    && !isGloballyPaused(db)
                    && lines.length > 0
                ) {
                    log('info', lines.join('; '))
                    nudge()
                }
            } catch (error) {
                log('error', `scan: ${message(error)}`)
            } finally {
                looking = false
            }
            await scans.wait(intervalMs)
        }
    }

    // Apart from the work: opening an app costs no AI and holds back nothing.
    async function sightLoop(): Promise<void> {
        while (!signal.aborted) {
            const waiting = listApps(db).map((app) => app.id)
            const next = async (): Promise<void> => {
                for (
                    let id = waiting.shift();
                    id && !signal.aborted;
                    id = waiting.shift()
                )
                    try {
                        const { ctx, ...fixEnv } = fixEnvOf({
                            ...env,
                            stop: () => signal.aborted,
                            fix: { ...env.fix, signal },
                        })
                        await seeApps({ ...fixEnv, ctx }, id)
                    } catch (error) {
                        log('error', `${id}: ${message(error)}`)
                    }
            }
            await Promise.all(Array.from({ length: SEEN_AT_ONCE }, next))
            await sights.wait(intervalMs)
        }
    }

    function nudgeOne(id: string): void {
        if (working.has(id)) again.add(id)
        else nextPass.set(id, 0)
    }

    function nudge(appId?: string): void {
        for (const id of appId ? [appId] : listApps(db).map((app) => app.id))
            nudgeOne(id)
        work.wake()
        sights.wake()
        if (appId) scans.wake()
    }

    restoreRepairs(db)
    tellRecovered(recoverInterrupted(recoveryEnv))
    return {
        nudge,
        workNow() {
            asked = true
            for (const app of listApps(db)) checkAgain(db, app.id)
            nudge()
            scans.wake()
        },
        working: () => [...working.keys()],
        looking: () => looking,
        stopped: run(),
    }
}
