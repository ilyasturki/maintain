import { keepWhy, withWhys } from '../core/whys.ts'
import { hasYes } from '../core/yes.ts'
import { listAttempts, updateAttempt } from '../core/attempts.ts'
import {
    type Finding,
    getFinding,
    patchFinding,
    setIntent,
    transition,
} from '../core/finding.ts'
import { liveIdOf } from '../core/past.ts'
import type { Intent } from '../core/types.ts'
import { getChange, patchChange, recordState } from '../core/changes.ts'
import type { App } from '../core/registry.ts'
import { type AttemptResult, appById, attemptFix, note } from './attempt.ts'
import { FixError, type FixEnv } from './env.ts'
import { carry, commitTree } from './folder.ts'
import { gitOut } from './git.ts'
import { keepPictures } from './pictures.ts'
import { acquireLock } from './lock.ts'
import {
    contains,
    discardBranch,
    fetchFrom,
    startBranch,
    syncClone,
    targetApp,
} from './clone.ts'
import {
    type Place,
    deliver,
    isBehind,
    pushHome,
    recordDelivery,
    refusal,
} from './deliver.ts'
import { ENDINGS, type Ending, addedEnding } from './endings.ts'
import { isUpdate, readChange, stoppedByRules } from './judge.ts'
import { computeDiff } from './gates.ts'
import { approveBotPr } from './merge-pr.ts'
import { breaksWithout, reprove } from './reprove.ts'
import {
    type Stuck,
    settleStuck,
    stuckChecks,
    stuckDelivery,
    stuckMerge,
} from './stuck.ts'
import { mergeKept, sentBefore, startSending } from './sent.ts'
import { agreedTo } from './standing.ts'
import { ALREADY_RED } from './verdict.ts'
import {
    closeProposal,
    deleteRemoteBranch,
    hasWorkflow,
    mergePullRequest,
    onGithub,
    openPullRequest,
    pushBranch,
    checksWords,
    defaultBranchCiRed,
    pullRequestChecks,
} from './publish.ts'

export type IntentResult = {
    findingId: string
    intent: string
    status: 'done' | 'skipped' | 'needs_you'
    reason: string | null
    attempt?: AttemptResult['status']
    ending?: Ending
}

export type RevertOutcome =
    | { ok: true; sha: string; url: string | null; place: Place }
    | { ok: false; reason: string; ending?: Ending }

class TakenBack extends Error {}

const BY_OWNER = { alone: false, watch: false }

const LATER = 'another attempt is running on this app'
const WITHDRAWN =
    'The robot that proposed it took it back, so there is nothing to do.'

const done = (f: Finding, intent: string): IntentResult => ({
    findingId: f.id,
    intent,
    status: 'done',
    reason: null,
})
const skipped = (
    f: Finding,
    intent: string,
    reason: string,
    ending?: Ending,
): IntentResult => ({
    findingId: f.id,
    intent,
    status: 'skipped',
    reason,
    ...(ending ? { ending } : {}),
})

async function withLock<T>(
    env: FixEnv,
    app: App,
    run: () => Promise<T>,
): Promise<T | null> {
    const lock = acquireLock(`${env.home}/work/${app.id}.lock`, env.ctx.now())
    if (!lock) return null
    try {
        return await run()
    } finally {
        lock.release()
    }
}

async function fetchBranch(
    env: FixEnv,
    app: App,
    dir: string,
    branch: string,
): Promise<boolean> {
    return await fetchFrom(env, app, dir, Boolean(app.remote), [
        `+refs/heads/${branch}:refs/heads/${branch}`,
    ])
}

export async function approve(
    env: FixEnv,
    finding: Finding,
    app: App,
): Promise<IntentResult> {
    const branch = finding.branch
    if (!branch) return skipped(finding, 'approve', 'the finding has no branch')
    const checkWanted = (): void => {
        if (getFinding(env.db, finding.id)?.intent !== finding.intent)
            throw new TakenBack('you took your yes back')
    }
    const online = async (sha: string, place: Place): Promise<IntentResult> => {
        if (finding.fix !== 'merge-pr')
            await recordDelivery(env, app, finding.id, place, sha)
        transition(env.db, finding.id, 'merged', {
            actor: 'user',
            now: env.ctx.now(),
            action: 'merged',
            detail: { approved: true, sha },
            patch: {
                mergedSha: sha,
                mergedAt: env.ctx.now().toISOString(),
                mergedAlone: false,
                watch: 'none',
            },
        })
        return done(finding, 'approve')
    }
    const outcome = await withLock(
        env,
        app,
        async (): Promise<IntentResult> => {
            const sent = await sentBefore(env, finding, app)
            if (sent) return await online(sent.sha, sent.place)
            if (finding.fix === 'merge-pr') {
                const result = await approveBotPr(
                    env,
                    finding,
                    app,
                    checkWanted,
                )
                if (!result.ok) {
                    if (result.withdrawn) {
                        const now = env.ctx.now()
                        transition(env.db, finding.id, 'dismissed', {
                            actor: 'runner',
                            now,
                            action: 'withdrawn',
                            detail: { reason: result.reason },
                            // It comes back if the robot opens it again.
                            patch: { dismissUntil: now.toISOString() },
                        })
                        patchChange(env.db, finding.id, {
                            why: WITHDRAWN,
                            failure: null,
                            failureNext: null,
                        })
                    }
                    if (result.stuck)
                        await settleStuck(
                            env,
                            finding,
                            app,
                            env.home,
                            result.stuck,
                        )
                    return skipped(finding, 'approve', result.reason)
                }
                const closed = result.sha === null
                transition(env.db, finding.id, closed ? 'resolved' : 'merged', {
                    actor: 'user',
                    now: env.ctx.now(),
                    action: closed ? 'closed' : 'merged',
                    detail: { approved: true, sha: result.sha },
                    patch: {
                        mergedSha: result.sha,
                        mergedAt: env.ctx.now().toISOString(),
                        mergedAlone: false,
                        watch: 'none',
                    },
                })
                return done(finding, 'approve')
            }
            const { dir, baseRef } = await syncClone(env, app)
            const proven = listAttempts(env.db, finding.id).findLast(
                (a) => a.outcome === 'proposed',
            )
            const stop = async (stuck: Stuck): Promise<IntentResult> => {
                await settleStuck(
                    env,
                    finding,
                    app,
                    dir,
                    stuck,
                    proven && agreedTo(env.db, finding, proven),
                )
                return skipped(
                    finding,
                    'approve',
                    stuck.reason,
                    'ending' in stuck ? stuck.ending : undefined,
                )
            }
            if (!(await fetchBranch(env, app, dir, branch)))
                return stop({
                    kind: 'redo',
                    cause: 'gone',
                    reason: `the branch ${branch} is gone`,
                })
            if (!proven?.headSha)
                return stop({
                    kind: 'redo',
                    cause: 'gone',
                    reason: 'the commit that was proven is unknown, so nothing can be checked against it',
                })
            const tip = (
                await gitOut(env, dir, ['rev-parse', `refs/heads/${branch}`])
            ).trim()
            if (tip !== proven.headSha) {
                const again = await reprove(
                    env,
                    finding,
                    app,
                    dir,
                    branch,
                    proven,
                    (
                        await gitOut(env, dir, [
                            'diff',
                            '--no-renames',
                            '--name-only',
                            '-z',
                            proven.headSha,
                            tip,
                        ])
                    )
                        .split('\0')
                        .filter(Boolean),
                )
                note(
                    env,
                    finding,
                    again.ok ? 'approve_reproved' : 'approve_blocked',
                    {
                        proven: proven.headSha,
                        tip,
                        reason: again.reason,
                        proofs: again.proofs.map((p) => ({
                            name: p.name,
                            ok: p.ok,
                        })),
                    },
                )
                const { diff } = again
                const against =
                    diff
                    && (await stoppedByRules(
                        env,
                        app,
                        finding,
                        proven.proofs,
                        () =>
                            readChange(
                                env,
                                app,
                                finding,
                                dir,
                                proven.baseSha as string,
                                diff,
                            ),
                        false,
                    ))
                if (against?.kind === 'stop') return stop(against)
                if (!again.ok)
                    return stop({
                        kind: 'stop',
                        ending: addedEnding(again.proofs),
                        reason: `the branch moved after it was proven (${proven.headSha.slice(0, 8)} to ${tip.slice(0, 8)}) and it does not pass again: ${again.reason}`,
                    })
                keepPictures(env, {
                    id: finding.id,
                    paths: again.diff?.changes.map(({ path }) => path) ?? [],
                    opening: again.opening ?? null,
                })
                if (!env.signal?.aborted)
                    updateAttempt(env.db, finding.id, proven.n, {
                        headSha: tip,
                        diff: again.diff?.summary ?? proven.diff,
                        proofs: [
                            ...proven.proofs.filter(
                                ({ name }) =>
                                    !name.startsWith('gate:')
                                    && !name.startsWith('start:'),
                            ),
                            ...again.proofs,
                        ],
                    })
                return stop({
                    kind: 'wait',
                    ending: ENDINGS.othersAdded,
                    reason: `someone added to ${branch} after it was proven (${proven.headSha.slice(0, 8)} to ${tip.slice(0, 8)}): it asks again`,
                })
            }
            const against = await stoppedByRules(
                env,
                app,
                finding,
                proven.proofs,
                async () => {
                    const from = proven.baseSha as string
                    const tree = await gitOut(env, dir, [
                        'rev-parse',
                        `${tip}^{tree}`,
                    ])
                    return await readChange(
                        env,
                        app,
                        finding,
                        dir,
                        from,
                        await computeDiff(env, dir, from, tree),
                    )
                },
                proven.how === 'recipe' && isUpdate(finding),
            )
            if (against) return stop(against)
            let sha: string
            let place: Place = 'sent'
            if (app.remote && finding.prUrl) {
                // Merging it would bring back what was taken out of the history online.
                if (
                    proven.baseSha
                    && !(await contains(env, dir, baseRef, proven.baseSha))
                )
                    return stop({
                        kind: 'redo',
                        cause: 'moved',
                        reason: `${baseRef} was rewritten since this was proven`,
                    })
                const workflow = await hasWorkflow(
                    env,
                    dir,
                    `refs/heads/${branch}`,
                )
                const checks = await pullRequestChecks(
                    env,
                    finding.prUrl,
                    workflow,
                    checkWanted,
                )
                // Checks that already failed without it say nothing about this change.
                const broken =
                    checks.state === 'red'
                    && !finding.detector.startsWith('ci/')
                    && (await defaultBranchCiRed(env, app)).red
                const told = getChange(env.db, finding.id).why === ALREADY_RED
                if (
                    !(broken && told)
                    && (checks.state === 'red' || checks.state === 'timeout')
                ) {
                    note(env, finding, 'approve_blocked', {
                        checks: checks.state,
                    })
                    if (!broken) return stop(stuckChecks(checks))
                    patchChange(env.db, finding.id, { why: ALREADY_RED })
                    return stop({
                        kind: 'wait',
                        ending: ENDINGS.alreadyRed,
                        reason: checksWords(checks),
                    })
                }
                checkWanted()
                const merged = await mergeKept(env, finding, {
                    sha: tip,
                    prUrl: finding.prUrl,
                    ...BY_OWNER,
                })
                if ('error' in merged)
                    return stop(
                        await stuckMerge(env, finding.prUrl, merged.error),
                    )
                sha = merged.sha
            } else {
                const delivered = await deliver(
                    env,
                    finding,
                    app,
                    branch,
                    proven,
                    (commit) => {
                        checkWanted()
                        startSending(env, finding, {
                            sha: commit,
                            prUrl: null,
                            ...BY_OWNER,
                        })
                    },
                )
                if (!delivered.ok) return stop(stuckDelivery(delivered))
                sha = delivered.sha
                place = delivered.place
                await deleteRemoteBranch(env, app, dir, branch)
            }
            return await online(sha, place)
        },
    ).catch((error: unknown) => {
        if (error instanceof TakenBack)
            return skipped(finding, 'approve', error.message)
        throw error
    })
    return outcome ?? skipped(finding, 'approve', LATER)
}

export async function reject(
    env: FixEnv,
    finding: Finding,
    app: App,
): Promise<IntentResult> {
    keepWhy(env.db, finding.id, finding.intentReason ?? '')
    const outcome = await withLock(env, app, async () => {
        if (finding.fix !== 'merge-pr') {
            const { dir } = await syncClone(env, app)
            if (app.remote && finding.prUrl) {
                const closed = await closeProposal(
                    env,
                    app,
                    dir,
                    finding.prUrl,
                    finding.branch,
                )
                if (closed.code !== 0)
                    return skipped(
                        finding,
                        'reject',
                        `the pull request could not be closed: ${(closed.stderr || closed.stdout).trim().slice(0, 200)}`,
                    )
            } else if (finding.branch)
                await deleteRemoteBranch(env, app, dir, finding.branch)
        }
        transition(env.db, finding.id, 'open', {
            actor: 'user',
            now: env.ctx.now(),
            action: 'rejected',
            detail: { branch: finding.branch, reason: finding.intentReason },
            patch: { hold: true, branch: null, prUrl: null },
        })
        return done(finding, 'reject')
    })
    return outcome ?? skipped(finding, 'reject', LATER)
}

export async function rejectIdea(
    env: FixEnv,
    finding: Finding,
    app: App,
): Promise<IntentResult> {
    keepWhy(env.db, finding.id, finding.intentReason ?? '')
    const settle = (): IntentResult => {
        transition(env.db, finding.id, 'dismissed', {
            actor: 'user',
            now: env.ctx.now(),
            action: 'rejected',
            detail: { branch: finding.branch },
            reason: finding.intentReason ?? 'rejected',
            patch: { branch: null, prUrl: null },
        })
        return done(finding, 'reject')
    }
    if (!finding.branch && !finding.prUrl) return settle()
    const outcome = await withLock(env, app, async () => {
        const { dir } = await syncClone(env, app)
        if (app.remote && finding.prUrl) {
            const closed = await closeProposal(
                env,
                app,
                dir,
                finding.prUrl,
                finding.branch,
            )
            if (closed.code !== 0)
                return skipped(
                    finding,
                    'reject',
                    `the pull request could not be closed: ${(closed.stderr || closed.stdout).trim().slice(0, 200)}`,
                )
        } else if (finding.branch)
            await deleteRemoteBranch(env, app, dir, finding.branch)
        return settle()
    })
    return outcome ?? skipped(finding, 'reject', LATER)
}

const REVERTS = 3

export async function revertMerged(
    env: FixEnv,
    finding: Finding,
    app: App,
    why: string,
): Promise<RevertOutcome> {
    let result: RevertOutcome = { ok: false, reason: 'not tried' }
    for (let round = 0; round < REVERTS; round++) {
        result = await revertOnce(env, finding, app, why)
        if (result.ok || !isBehind(result.reason)) break
    }
    if (result.ok)
        await recordDelivery(
            env,
            app,
            finding.id,
            result.place,
            result.sha,
            finding.mergedSha,
        )
    return result
}

const undoRefusal = (error: string): Ending =>
    refusal(error) === ENDINGS.notSent ? ENDINGS.unreachable : ENDINGS.refused

// Undoing an earlier repair must not have the same one made again at the next look.
function holdTwin(env: FixEnv, finding: Finding): void {
    const live = getFinding(env.db, liveIdOf(finding))
    if (!live || live.id === finding.id || live.state !== 'open') return
    patchFinding(
        env.db,
        live.id,
        { hold: true },
        { actor: 'user', now: env.ctx.now(), action: 'held' },
    )
}

// What stopped an earlier undo may be gone once a later change is.
function mayUndoAgain(env: FixEnv, appId: string): void {
    env.db
        .query(
            `UPDATE changes SET failure = NULL, failure_next = NULL
             WHERE failure IN (?, ?) AND id IN (SELECT id FROM findings WHERE app_id = ?)`,
        )
        .run(ENDINGS.undoClash.failure, ENDINGS.undoBreaks.failure, appId)
}

async function revertOnce(
    env: FixEnv,
    finding: Finding,
    app: App,
    why: string,
): Promise<RevertOutcome> {
    const target = finding.mergedSha
    if (!target)
        return {
            ok: false,
            reason: 'the finding has no merged commit',
            ending: ENDINGS.undoGone,
        }
    const branch = `maintain/revert-${finding.id.slice(0, 8)}`
    const { dir, base, baseRef } = await startBranch(env, app, branch)
    const stop = async (
        reason: string,
        ending: Ending,
    ): Promise<RevertOutcome> => {
        await discardBranch(env, dir, branch, base)
        return { ok: false, reason, ending }
    }
    if (!(await contains(env, dir, base, target)))
        return await stop(
            `${baseRef} does not hold ${target}`,
            ENDINGS.undoGone,
        )
    const parents = (
        await gitOut(env, dir, ['rev-list', '--parents', '-n', '1', target])
    ).split(' ')
    const undone = await carry(env, dir, {
        from: target,
        to: parents[1] ?? (await gitOut(env, dir, ['mktree'], { input: '' })),
        onto: base,
    })
    if ('clash' in undone)
        return await stop(
            `the revert conflicts: ${undone.clash.slice(0, 200)}`,
            ENDINGS.undoClash,
        )
    if (
        undone.tree
        === (await gitOut(env, dir, ['rev-parse', `${base}^{tree}`]))
    )
        return await stop('the revert changes nothing', ENDINGS.undoGone)
    const subject = finding.title.replace(/\s+/g, ' ').trim()
    const message =
        `revert(${finding.watcher}): ${subject} [${finding.id.slice(0, 8)}]`.slice(
            0,
            72,
        )
    await gitOut(env, dir, [
        'update-ref',
        `refs/heads/${branch}`,
        await commitTree(env, dir, {
            tree: undone.tree,
            parents: [base],
            message: `${message}\n`,
        }),
    ])
    if (base !== target) {
        const broken = await breaksWithout(env, finding, app, dir, base, branch)
        if (broken) return await stop(broken, ENDINGS.undoBreaks)
    }
    if (await onGithub(env, app)) {
        const pushed = await pushBranch(env, app, dir, branch)
        if ('error' in pushed)
            return await stop(
                `push failed: ${pushed.error.slice(0, 200)}`,
                undoRefusal(pushed.error),
            )
        const pr = await openPullRequest(
            env,
            app,
            pushed.branch,
            message,
            `Reverts ${target}.\n\n${why}\n`,
        )
        if ('url' in pr) {
            const merged = await mergePullRequest(
                env,
                pr.url,
                await gitOut(env, dir, ['rev-parse', branch]),
            )
            if ('error' in merged)
                return { ok: false, reason: `merge failed: ${merged.error}` }
            return { ok: true, sha: merged.sha, url: pr.url, place: 'sent' }
        }
        if (!pr.unusable)
            return { ok: false, reason: `pull request failed: ${pr.error}` }
        await deleteRemoteBranch(env, app, dir, pushed.branch)
    }
    const sha = await gitOut(env, dir, ['rev-parse', branch])
    const pushed = await pushHome(env, app, dir, baseRef, sha)
    await discardBranch(env, dir, branch, base)
    return pushed.ok ?
            { ok: true, sha, url: null, place: pushed.place }
        :   {
                ok: false,
                reason: `push failed: ${pushed.error}`,
                ending: undoRefusal(pushed.error),
            }
}

export async function undo(
    env: FixEnv,
    finding: Finding,
    app: App,
): Promise<IntentResult> {
    const reason = finding.intentReason
    const outcome = await withLock(
        env,
        app,
        async (): Promise<IntentResult> => {
            const result = await revertMerged(
                env,
                finding,
                app,
                reason ?? 'Reverted on request.',
            )
            if (!result.ok) {
                note(env, finding, 'undo_failed', { reason: result.reason })
                return {
                    findingId: finding.id,
                    intent: 'undo',
                    status: 'needs_you',
                    reason: result.reason,
                    ...(result.ending ? { ending: result.ending } : {}),
                }
            }
            const now = env.ctx.now()
            transition(env.db, finding.id, 'reverted', {
                actor: 'user',
                now,
                action: 'reverted',
                detail: { revertSha: result.sha, url: result.url, reason },
            })
            transition(env.db, finding.id, 'open', {
                actor: 'runner',
                now,
                detail: { reason },
                patch: { hold: true, watch: 'none' },
            })
            holdTwin(env, finding)
            mayUndoAgain(env, finding.appId)
            return done(finding, 'undo')
        },
    )
    return outcome ?? skipped(finding, 'undo', LATER)
}

// The yes covers the same update made again from what is online now, so it is made at once.
async function finishApproved(
    env: FixEnv,
    finding: Finding,
    approved: IntentResult,
): Promise<IntentResult> {
    let result = approved
    while (hasYes(env.db, finding.id)) {
        const made = await attemptFix(env, finding.id, { force: true })
        if (made.status === 'merged') return done(finding, 'approve')
        result = skipped(finding, 'approve', made.reason ?? made.status)
        if (made.status !== 'proposed') break
    }
    return result
}

async function buildIdea(env: FixEnv, finding: Finding): Promise<IntentResult> {
    const result = await attemptFix(env, finding.id, { force: true })
    return {
        findingId: finding.id,
        intent: 'approve',
        status:
            result.status === 'needs_you' ? 'needs_you'
            : ['proposed', 'merged', 'parked'].includes(result.status) ? 'done'
            : 'skipped',
        reason: result.reason,
    }
}

export async function processIntent(
    env: FixEnv,
    findingId: string,
): Promise<IntentResult> {
    const intent = getFinding(env.db, findingId)?.intent ?? 'none'
    const result = await runIntent(env, findingId).catch(
        (error: unknown): IntentResult => ({
            findingId,
            intent,
            status: 'skipped',
            reason: error instanceof Error ? error.message : String(error),
            ...(error instanceof FixError && error.ending ?
                { ending: error.ending }
            :   {}),
        }),
    )
    if (result.status !== 'skipped') {
        const now = env.ctx.now()
        const at = now.toISOString()
        if (result.status === 'done' && result.intent === 'reject')
            patchChange(env.db, findingId, { refusedAt: at, undoneAt: null })
        if (result.status === 'done' && result.intent === 'undo')
            patchChange(env.db, findingId, { undoneAt: at })
        if (result.status === 'done' && result.intent !== 'fix')
            patchChange(env.db, findingId, {
                failure: null,
                failureNext: null,
            })
        if (result.attempt === undefined) recordState(env.db, findingId, now)
    }
    return result
}

async function runIntent(
    env: FixEnv,
    findingId: string,
): Promise<IntentResult> {
    const finding = getFinding(env.db, findingId)
    if (!finding?.intent)
        return {
            findingId,
            intent: 'none',
            status: 'skipped',
            reason: 'no intent',
        }
    const app = targetApp(
        withWhys(env.db, appById(env, finding.appId), finding.id),
        finding,
    )
    const pressed = { ...env, pressed: true }
    switch (finding.intent) {
        case 'approve':
            if (finding.fix === 'feature' && finding.state !== 'proposed')
                return buildIdea(env, finding)
            return await finishApproved(
                env,
                finding,
                await approve(pressed, finding, app),
            )
        case 'reject':
            return finding.fix === 'feature' ?
                    await rejectIdea(pressed, finding, app)
                :   await reject(pressed, finding, app)
        case 'undo':
            return await undo(pressed, finding, app)
        case 'fix': {
            const result = await attemptFix(env, finding.id, { force: true })
            return {
                findingId,
                intent: 'fix',
                status: result.status === 'skipped' ? 'skipped' : 'done',
                reason: result.reason,
                attempt: result.status,
            }
        }
    }
}

const UNABLE: Partial<
    Record<Intent, { failure: string; failureNext: string }>
> = {
    approve: {
        failure: 'It could not go online. Nothing was changed.',
        failureNext: 'Put it online again, or say no to it.',
    },
    undo: {
        failure: 'It could not be undone. Your app is as it was.',
        failureNext: 'Try again, or ask for the opposite change.',
    },
    reject: {
        failure: 'It could not be cleaned up. Your app was not changed.',
        failureNext: 'Say no to it again.',
    },
}

export function giveUpIntent(env: FixEnv, result: IntentResult): void {
    const finding = getFinding(env.db, result.findingId)
    const intent = finding?.intent
    const unable = intent && UNABLE[intent]
    if (!finding || !unable || result.status === 'done') return
    // The owner asked for something else while it was tried.
    if (result.intent !== intent) return
    // An idea approved from the command line is still to be built.
    if (
        intent === 'approve'
        && finding.fix === 'feature'
        && finding.state !== 'proposed'
    )
        return
    if (result.reason === LATER) return
    const now = env.ctx.now()
    note(env, finding, 'intent_failed', { intent, reason: result.reason })
    setIntent(env.db, finding.id, null, { actor: 'runner', now })
    patchChange(env.db, finding.id, result.ending ?? unable)
    recordState(env.db, finding.id, now)
}
