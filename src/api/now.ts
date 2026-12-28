import { getFinding } from '../core/finding.ts'
import { getMeta } from '../core/meta.ts'
import type { Intent } from '../core/types.ts'
import { DETECTORS } from '../detectors/index.ts'
import { daemonLockPath, readLock } from '../daemon/lock.ts'
import { type FixEnv, giveUpIntent, processIntent } from '../fix/index.ts'
import type { QueryEnv } from './queries.ts'
import type { ActionOutcome, DaemonState } from './types.ts'

const PASS_SECONDS = 60

export function daemonState(env: QueryEnv): DaemonState {
    if (env.ctx.dry || readLock(daemonLockPath(env.home)).state !== 'held')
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
        detectors: env.detectors ?? DETECTORS,
        claudeBin: process.env.MAINTAIN_CLAUDE_BIN,
        engine: env.engine,
    }
}

async function step(
    env: QueryEnv,
    id: string,
    intent: Intent,
): Promise<ActionOutcome> {
    const result = await processIntent(fixEnv(env), id)
    const failed =
        result.attempt !== undefined
        && !['merged', 'proposed', 'parked', 'needs_you'].includes(
            result.attempt,
        )
    const outcome: ActionOutcome = {
        ran: true,
        status: failed ? 'skipped' : result.status,
        reason: result.reason,
    }
    if (outcome.status === 'skipped')
        giveUpIntent(fixEnv(env), { ...result, intent, status: 'skipped' })
    // A stop asked meanwhile was turned away by this very work: it is carried out now.
    if (intent !== 'reject' && getFinding(env.db, id)?.intent === 'reject')
        await step(env, id, 'reject')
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
        void step(env, id, finding.intent)
        return { ran: true, status: 'started', reason: null }
    }
    return step(env, id, finding.intent)
}
