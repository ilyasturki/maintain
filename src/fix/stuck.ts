import { patchChange, recordState } from '../core/changes.ts'
import {
    type Finding,
    getFinding,
    setIntent,
    transition,
} from '../core/finding.ts'
import type { App } from '../core/registry.ts'
import { type Shown, keepYes } from '../core/yes.ts'
import type { Delivered } from './deliver.ts'
import { ENDINGS, type Ending } from './endings.ts'
import type { FixEnv } from './env.ts'
import {
    type ChecksResult,
    checksWords,
    deleteRemoteBranch,
    gh,
    closeProposal,
} from './publish.ts'

export const REDO = {
    moved: 'Your app changed at the same place since',
    checks: 'The checks that run online did not pass',
    rule: 'One of your rules keeps part of it as it is',
    gone: 'The prepared change was not there any more',
    bot: 'The robot that made it changed it since your yes',
} as const

export type Cause = keyof typeof REDO

// What keeps a prepared change from going online, and what becomes of it.
export type Stuck = { reason: string } & (
    | { kind: 'wait'; ending: Ending }
    | { kind: 'redo'; cause: Cause }
    | { kind: 'already' }
    // A rule keeps all of it: there is nothing left to offer.
    | { kind: 'kept' }
    | { kind: 'stop'; ending: Ending }
)

const REDOS = 2

export const stuckDelivery = (
    delivered: Extract<Delivered, { ok: false }>,
): Stuck => {
    const { reason, ending } = delivered
    if (delivered.stuck) return delivered.stuck
    if (ending === ENDINGS.movedClash || ending === ENDINGS.movedBreaks)
        return { kind: 'redo', cause: 'moved', reason }
    if (ending === ENDINGS.already) return { kind: 'already', reason }
    return { kind: 'wait', ending, reason }
}

export const stuckChecks = (checks: ChecksResult): Stuck =>
    checks.state === 'timeout' ?
        {
            kind: 'wait',
            ending: ENDINGS.stillChecking,
            reason: checksWords(checks),
        }
    :   { kind: 'redo', cause: 'checks', reason: checksWords(checks) }

function mergeEnding(error: string): Ending {
    if (/head branch was modified|head sha/i.test(error))
        return ENDINGS.changedByOthers
    if (/review|policy|protected|approv/i.test(error))
        return ENDINGS.needsApproval
    if (/could not resolve|timed out|connection|HTTP 5\d\d/i.test(error))
        return ENDINGS.notSent
    return ENDINGS.refused
}

export async function stuckMerge(
    env: FixEnv,
    url: string,
    error: string,
): Promise<Stuck> {
    const seen = await gh(env, ['pr', 'view', url, '--json', 'mergeable'])
    const clashes =
        /"CONFLICTING"/.test(seen.stdout)
        || /cannot be cleanly created|merge conflict/i.test(error)
    return clashes ?
            { kind: 'redo', cause: 'moved', reason: error }
        :   { kind: 'wait', ending: mergeEnding(error), reason: error }
}

function redosSinceTheOwner(env: FixEnv, id: string): number {
    return env.db
        .query<{ n: number }, [string, string]>(
            `SELECT COUNT(*) AS n FROM events WHERE finding_id = ? AND action = 'redo'
             AND id > COALESCE((SELECT MAX(id) FROM events WHERE finding_id = ? AND actor = 'user'), 0)`,
        )
        .get(id, id)!.n
}

async function drop(
    env: FixEnv,
    finding: Finding,
    app: App,
    dir: string,
): Promise<void> {
    if (app.remote && finding.prUrl)
        await closeProposal(env, app, dir, finding.prUrl, finding.branch)
    else if (finding.branch)
        await deleteRemoteBranch(env, app, dir, finding.branch)
}

// The finding is `proposed`; returns what is true of it now. A yes outlives only a clash with what is online.
export async function settleStuck(
    env: FixEnv,
    finding: Finding,
    app: App,
    dir: string,
    stuck: Stuck,
    yes: Shown | null = null,
): Promise<void> {
    // A stop cuts the checks short: what they said then means nothing.
    if (env.signal?.aborted) return
    const { db } = env
    const isTakenBack = (): boolean => {
        const current = getFinding(db, finding.id)
        return (
            current?.state !== 'proposed' || current.intent !== finding.intent
        )
    }
    if (isTakenBack()) return
    const now = env.ctx.now()
    const stop = (ending: Ending, patch: { branch?: null; prUrl?: null }) => {
        transition(db, finding.id, 'needs_you', {
            actor: 'runner',
            now,
            detail: { reason: stuck.reason },
            patch,
        })
        patchChange(db, finding.id, ending)
    }
    if (stuck.kind === 'wait') patchChange(db, finding.id, stuck.ending)
    else if (stuck.kind === 'stop') stop(stuck.ending, {})
    else if (stuck.kind === 'already') {
        await drop(env, finding, app, dir)
        if (isTakenBack()) return
        transition(db, finding.id, 'resolved', {
            actor: 'runner',
            now,
            detail: { reason: stuck.reason },
            patch: { branch: null, prUrl: null },
        })
        patchChange(db, finding.id, {
            why: ENDINGS.already.failure,
            failure: null,
            failureNext: null,
        })
    } else if (stuck.kind === 'kept') {
        const theirs = finding.fix === 'merge-pr'
        if (!theirs) await drop(env, finding, app, dir)
        if (isTakenBack()) return
        transition(db, finding.id, 'open', {
            actor: 'runner',
            now,
            action: 'kept',
            detail: { reason: stuck.reason },
            patch: theirs ? {} : { branch: null, prUrl: null },
        })
        patchChange(db, finding.id, { failure: null, failureNext: null })
    } else {
        await drop(env, finding, app, dir)
        if (isTakenBack()) return
        if (redosSinceTheOwner(env, finding.id) >= REDOS)
            stop(
                stuck.cause === 'checks' ?
                    ENDINGS.onlineChecksStay
                :   ENDINGS.keepsMoving,
                { branch: null, prUrl: null },
            )
        else
            db.transaction(() => {
                transition(db, finding.id, 'open', {
                    actor: 'runner',
                    now,
                    action: 'redo',
                    detail: { reason: stuck.reason },
                    patch: {
                        branch: null,
                        prUrl: null,
                        attempts: Math.max(0, finding.attempts - 1),
                    },
                })
                setIntent(db, finding.id, 'fix', { actor: 'runner', now })
                patchChange(db, finding.id, {
                    why: REDO[stuck.cause],
                    failure: null,
                    failureNext: null,
                    retryAt: null,
                    beforePicture: null,
                    afterPicture: null,
                    resume: null,
                })
                if (yes && stuck.cause === 'moved') keepYes(db, finding.id, yes)
            })()
    }
    recordState(db, finding.id, now)
}
