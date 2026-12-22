import { listAttempts, updateAttempt } from '../core/attempts.ts'
import type { Db } from '../core/db.ts'
import { patchChange, recordState, settleStop } from '../core/changes.ts'
import { getFinding, transition } from '../core/finding.ts'
import { endAgentRun, runningAgents } from '../agent/record.ts'
import { keepRetry } from './attempt.ts'
import type { FixEnv } from './env.ts'
import { isLocked } from './lock.ts'

const REASON = 'the program stopped while it was working on this'

const startedByRetry = (db: Db, id: string, attempt: number): boolean =>
    db
        .query(
            `SELECT 1 FROM events WHERE finding_id = ? AND action = 'fix_started'
             AND json_extract(detail, '$.attempt') = ? AND json_extract(detail, '$.intent') = 'fix'`,
        )
        .get(id, attempt) !== null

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
        const unfinished = listAttempts(db, id).filter((a) => !a.finishedAt)
        for (const attempt of unfinished)
            updateAttempt(db, id, attempt.n, {
                finishedAt: at,
                outcome: 'parked',
                error: REASON,
            })
        if (unfinished.some((a) => startedByRetry(db, id, a.n)))
            keepRetry(env, id)
        else recordState(db, id, now)
        settleStop(db, id, now)
    }
    for (const run of runningAgents(db))
        if (!run.appId || !busy(run.appId)) {
            if (run.changeId && run.sessionId)
                patchChange(db, run.changeId, { resume: run.sessionId })
            endAgentRun(db, run.id, {
                at,
                status: 'stopped',
                error: REASON,
                sessionId: run.sessionId,
            })
        }
    return stuck.length
}
