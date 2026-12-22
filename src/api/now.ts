import { recordEvent } from '../core/events.ts'
import { getFinding, setIntent } from '../core/finding.ts'
import { getMeta } from '../core/meta.ts'
import { DETECTORS } from '../detectors/index.ts'
import { daemonLockPath, readLock } from '../daemon/lock.ts'
import { type FixEnv, processIntent } from '../fix/index.ts'
import type { QueryEnv } from './queries.ts'
import type { ActionOutcome, DaemonState } from './types.ts'

const PASS_SECONDS = 60

export function daemonState(env: QueryEnv): DaemonState {
    if (readLock(daemonLockPath(env.home)).state !== 'held')
        return { running: false, nextPassSeconds: null }
    const last = getMeta(env.db, 'last_tick')
    const due =
        (last ? Date.parse(last) : env.ctx.now().getTime())
        + PASS_SECONDS * 1000
    return {
        running: true,
        nextPassSeconds: Math.max(
            0,
            Math.round((due - env.ctx.now().getTime()) / 1000),
        ),
    }
}

export function fixEnv(env: QueryEnv): FixEnv {
    return {
        db: env.db,
        ctx: env.ctx,
        home: env.home,
        configDir: env.configDir,
        detectors: DETECTORS,
        claudeBin: process.env.MAINTAIN_CLAUDE_BIN,
        engine: env.engine,
    }
}

async function step(env: QueryEnv, id: string): Promise<ActionOutcome> {
    let outcome: ActionOutcome
    try {
        const result = await processIntent(fixEnv(env), id)
        const failed =
            result.attempt !== undefined
            && !['merged', 'proposed', 'parked', 'needs_you'].includes(
                result.attempt,
            )
        outcome = {
            ran: true,
            status: failed ? 'skipped' : result.status,
            reason: result.reason,
        }
    } catch (error) {
        outcome = {
            ran: true,
            status: 'skipped',
            reason: error instanceof Error ? error.message : String(error),
        }
    }
    const left = getFinding(env.db, id)
    if (left?.intent && outcome.status === 'skipped') {
        const now = env.ctx.now()
        recordEvent(env.db, {
            ts: now.toISOString(),
            appId: left.appId,
            findingId: id,
            actor: 'runner',
            action: 'intent_failed',
            detail: { intent: left.intent, reason: outcome.reason },
        })
        setIntent(env.db, id, null, { actor: 'runner', now })
    }
    return outcome
}

export async function actNow(
    env: QueryEnv,
    id: string,
): Promise<ActionOutcome> {
    const finding = getFinding(env.db, id)
    if (!finding?.intent) return { ran: false, status: 'queued', reason: null }
    const daemon = daemonState(env)
    if (daemon.running) {
        env.runner?.nudge(finding.appId)
        return {
            ran: false,
            status: 'queued',
            reason: null,
            nextPassSeconds: daemon.nextPassSeconds,
        }
    }
    const long =
        finding.intent === 'fix'
        || (finding.intent === 'approve'
            && finding.fix === 'feature'
            && finding.state !== 'proposed')
    if (long) {
        void step(env, id)
        return { ran: true, status: 'started', reason: null }
    }
    return step(env, id)
}
