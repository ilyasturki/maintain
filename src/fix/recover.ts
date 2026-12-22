import { listAttempts, updateAttempt } from '../core/attempts.ts'
import { recordState } from '../core/changes.ts'
import { getFinding, transition } from '../core/finding.ts'
import { endAgentRun, runningAgents } from '../agent/record.ts'
import type { FixEnv } from './env.ts'
import { isLocked } from './lock.ts'

const REASON = 'the program stopped while it was working on this'

export function recoverInterrupted(env: FixEnv): number {
    const { db } = env
    const now = env.ctx.now()
    const at = now.toISOString()
    const busy = (appId: string): boolean =>
        isLocked(`${env.home}/work/${appId}.lock`)
    const stuck = db
        .query<{ id: string; appId: string }, []>(
            "SELECT id, app_id AS appId FROM findings WHERE state IN ('queued', 'fixing')",
        )
        .all()
        .filter((row) => !busy(row.appId))
    for (const { id } of stuck) {
        if (getFinding(db, id)?.state === 'queued')
            transition(db, id, 'fixing', { actor: 'runner', now })
        transition(db, id, 'open', {
            actor: 'runner',
            now,
            action: 'fix_parked',
            detail: { reason: REASON },
        })
        for (const attempt of listAttempts(db, id))
            if (!attempt.finishedAt)
                updateAttempt(db, id, attempt.n, {
                    finishedAt: at,
                    outcome: 'parked',
                    error: REASON,
                })
        recordState(db, id, now)
    }
    for (const run of runningAgents(db))
        if (!run.appId || !busy(run.appId))
            endAgentRun(db, run.id, { at, status: 'stopped', error: REASON })
    return stuck.length
}
