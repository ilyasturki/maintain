import { listAttempts, updateAttempt } from '../core/attempts.ts'
import type { Db } from '../core/db.ts'
import {
    isStopping,
    patchChange,
    recordState,
    settleStop,
} from '../core/changes.ts'
import { sendingOf } from '../core/sending.ts'
import { getFinding, transition } from '../core/finding.ts'
import { endAgentRun, runningAgents } from '../agent/record.ts'
import { keepRetry } from './attempt.ts'
import type { FixEnv } from './env.ts'
import { acquireLock, isLocked } from './lock.ts'

const REASON = 'the program stopped while it was working on this'

const startedByRetry = (db: Db, id: string, attempt: number): boolean =>
    db
        .query(
            `SELECT 1 FROM events WHERE finding_id = ? AND action = 'fix_started'
             AND json_extract(detail, '$.attempt') = ? AND json_extract(detail, '$.intent') = 'fix'`,
        )
        .get(id, attempt) !== null

const committed = (db: Db, id: string, attempt: number): boolean =>
    db
        .query(
            `SELECT 1 FROM events WHERE finding_id = ? AND action = 'committed'
             AND json_extract(detail, '$.attempt') = ?`,
        )
        .get(id, attempt) !== null

// Puts back in line what nobody works on any more, such as after a closed terminal.
export function recoverChanges(
    env: FixEnv,
    isWorking: (appId: string) => boolean = () => false,
): number {
    const { db } = env
    const now = env.ctx.now()
    const at = now.toISOString()
    const apps = db
        .query<{ appId: string }, []>(
            "SELECT DISTINCT app_id AS appId FROM findings WHERE state IN ('queued', 'fixing')",
        )
        .all()
    let recovered = 0
    for (const { appId } of apps) {
        if (isWorking(appId)) continue
        const lock = acquireLock(`${env.home}/work/${appId}.lock`, now)
        if (!lock) continue
        try {
            const stuck = db
                .query<{ id: string }, [string]>(
                    "SELECT id FROM findings WHERE app_id = ? AND state IN ('queued', 'fixing')",
                )
                .all(appId)
            for (const { id } of stuck) recover(env, id, now, at)
            recovered += stuck.length
        } finally {
            lock.release()
        }
    }
    return recovered
}

function recover(env: FixEnv, id: string, now: Date, at: string): void {
    const { db } = env
    if (getFinding(db, id)?.state === 'queued')
        transition(db, id, 'fixing', { actor: 'runner', now })
    const unfinished = listAttempts(db, id).filter((a) => !a.finishedAt)
    // Stopped, and it may have been pushed: the no to a proposal takes it down.
    const pushed =
        isStopping(db, id) && !sendingOf(db, id) ?
            unfinished.findLast((a) => committed(db, id, a.n))
        :   undefined
    transition(db, id, pushed ? 'proposed' : 'open', {
        actor: 'runner',
        now,
        action: 'fix_parked',
        detail: { reason: REASON },
        ...(pushed ?
            { patch: { branch: pushed.branch, prUrl: pushed.prUrl } }
        :   {}),
    })
    for (const attempt of unfinished)
        updateAttempt(db, id, attempt.n, {
            finishedAt: at,
            outcome: 'parked',
            error: REASON,
        })
    if (unfinished.some((a) => startedByRetry(db, id, a.n))) keepRetry(env, id)
    else recordState(db, id, now)
    settleStop(db, id, now)
    endAgents(db, at, (run) => run.changeId === id)
}

function endAgents(
    db: Db,
    at: string,
    isOver: (run: ReturnType<typeof runningAgents>[number]) => boolean,
): void {
    for (const run of runningAgents(db)) {
        if (!isOver(run)) continue
        if (run.changeId && run.sessionId)
            patchChange(db, run.changeId, { resume: run.sessionId })
        endAgentRun(db, run.id, {
            at,
            status: 'stopped',
            error: REASON,
            sessionId: run.sessionId,
        })
    }
}

export function recoverInterrupted(env: FixEnv): number {
    const recovered = recoverChanges(env)
    endAgents(
        env.db,
        env.ctx.now().toISOString(),
        ({ appId }) => !appId || !isLocked(`${env.home}/work/${appId}.lock`),
    )
    return recovered
}
