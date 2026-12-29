import { BRAND } from '../core/brand.ts'
import {
    type Assessment,
    allowedBy,
    assessAll,
    botSettings,
    holdsAsMajor,
    holdsForNow,
    summaryOf,
} from '../detectors/ci/bot-pr-gates.ts'
import { insertAttempt, listAttempts, updateAttempt } from '../core/attempts.ts'
import { isStopping, patchChange } from '../core/changes.ts'
import { type Finding, transition } from '../core/finding.ts'
import type { App } from '../core/registry.ts'
import { isDoubted } from '../core/whys.ts'
import type { FindingState, Outcome, Policy } from '../core/types.ts'
import type { Proof } from '../core/attempts.ts'
import { type AttemptResult, note } from './attempt.ts'
import { alwaysAsks } from './always-asks.ts'
import { ENDINGS, heldFor, refusedBefore } from './endings.ts'
import {
    Unjudged,
    keepRefusal,
    leaveOut,
    readPull,
    refusedBy,
    stoppedByRules,
} from './judge.ts'
import { ruleProof } from './rules.ts'
import type { FixEnv } from './env.ts'
import { closeKept, mergeKept } from './sent.ts'
import { gh } from './publish.ts'
import { REDO, type Stuck, stuckMerge } from './stuck.ts'
import { DOUBTED, decide, refusedOnce } from './verdict.ts'

type Evidence = { number?: number; sha?: string; action?: string }

export function evidenceOf(finding: Finding): Evidence {
    const e = finding.evidence
    return e && typeof e === 'object' && !Array.isArray(e) ?
            (e as Evidence)
        :   {}
}

export function commentFor(a: Assessment, app: App): string {
    if (a.replacedBy)
        return `Closed by ${BRAND}: #${a.replacedBy} replaces this pull request, it updates the same packages.`
    return `Closed by ${BRAND}: ${a.missingFile} no longer exists on ${app.defaultBranch}, so there is nothing left to update.`
}

export function auditLine(a: Assessment, verb: 'merged' | 'closed'): string {
    const who = a.pull.author.replace(/\[bot\]$/, '')
    const why =
        verb === 'closed' ?
            a.replacedBy ?
                `replaced by #${a.replacedBy}`
            :   `${a.missingFile} is gone`
        :   summaryOf(a)
    return `${verb} pull request #${a.pull.number} by ${who} (${why})`
}

async function assess(
    env: FixEnv,
    app: App,
    number: number,
): Promise<Assessment | null> {
    const settings = await botSettings(env.ctx, app, env.configDir)
    const all = await assessAll(env.ctx, app, settings)
    return all.find((a) => a.pull.number === number) ?? null
}

function gateProofs(a: Assessment): Proof[] {
    if (a.action === 'close')
        return [
            {
                name: 'dead pull request',
                ok: true,
                detail: a.reason,
                durationMs: 0,
            },
        ]
    return a.gates.map((g) => ({
        name: g.name,
        ok: g.ok,
        detail: g.detail,
        durationMs: 0,
    }))
}

export function holdReasons(
    finding: Finding,
    policy: Policy,
    modeChosen: boolean,
): string[] {
    return decide({
        finding,
        policy,
        modeChosen,
        proofStrength: 'strong',
        agentTouched: false,
        extraBlockers:
            policy.mode === 'auto' && allowedBy(policy) !== 'merge' ?
                ['bot pull requests are not set to merge']
            :   [],
    }).reasons
}

function stillSettling(a: Assessment | null): boolean {
    if (!a || a.action !== 'none') return false
    const failed = a.gates.filter((g) => !g.ok && !holdsAsMajor(a, g))
    return failed.length > 0 && failed.every((g) => holdsForNow(a, g))
}

function failedWords(a: Assessment | null): string {
    if (!a) return 'the pull request is no longer open'
    return a.gates
        .filter((g) => !g.ok)
        .map((g) => `${g.name}: ${g.detail}`)
        .join('; ')
}

export async function runMergePr(
    env: FixEnv,
    initial: Finding,
    app: App,
    policy: Policy,
    start: (finding: Finding) => Finding,
): Promise<AttemptResult> {
    const { db, ctx } = env
    const wanted = evidenceOf(initial)
    const finding = start(initial)
    const n = insertAttempt(db, {
        findingId: finding.id,
        how: 'recipe',
        startedAt: ctx.now().toISOString(),
    })
    note(env, finding, 'fix_started', {
        attempt: n,
        how: 'recipe',
        mode: policy.mode,
        intent: initial.intent,
    })
    let proofs: Proof[] = []
    const conclude = (
        outcome: Outcome,
        to: FindingState,
        detail: {
            reason?: string
            sha?: string | null
            patch?: Parameters<typeof transition>[3]['patch']
            action?: string
            extra?: Record<string, unknown>
        } = {},
    ): AttemptResult => {
        const counted = outcome !== 'parked'
        const attempts = finding.attempts + (counted ? 1 : 0)
        let state = to
        if (state === 'open' && counted && attempts >= policy.maxAttempts)
            state = 'gave_up'
        updateAttempt(db, finding.id, n, {
            finishedAt: ctx.now().toISOString(),
            outcome,
            error: detail.reason ?? null,
            proofs,
            headSha: detail.sha ?? null,
            prUrl: detail.patch?.prUrl ?? null,
            branch: detail.patch?.branch ?? null,
        })
        transition(db, finding.id, state, {
            actor: 'runner',
            now: ctx.now(),
            action:
                detail.action
                ?? (outcome === 'merged' || outcome === 'proposed' ?
                    outcome
                :   `fix_${outcome}`),
            detail: {
                attempt: n,
                ...(detail.reason ? { reason: detail.reason } : {}),
                ...detail.extra,
            },
            patch: { attempts, ...detail.patch },
        })
        return {
            findingId: finding.id,
            status:
                state === 'needs_you' && outcome !== 'merged' ? 'needs_you'
                : outcome === 'error' ? 'error'
                : outcome === 'failed_gate' ? 'failed_gate'
                : outcome === 'proposed' ? 'proposed'
                : outcome === 'parked' ? 'parked'
                : 'merged',
            reason: detail.reason ?? null,
            attempt: n,
        }
    }
    try {
        const a = await assess(env, app, Number(wanted.number))
        if (a) proofs = gateProofs(a)
        updateAttempt(db, finding.id, n, { proofs })
        if (stillSettling(a))
            return conclude('parked', 'open', {
                reason: failedWords(a),
            })
        if (!a || a.action === 'none' || a.action !== wanted.action)
            return conclude('failed_gate', 'open', {
                reason: failedWords(a) || a?.reason || 'it is no longer safe',
            })
        if (!app.remote) throw new Error('the app has no GitHub remote')
        let readAsks: string | null = null
        const broken = async (): Promise<AttemptResult | null> => {
            const read = await readPull(env, app, finding, a)
            readAsks = read.asks
            const [first] = read.broken
            if (first) {
                leaveOut(db, app, finding, read.broken, [])
                keepRefusal(env, finding, first.rule)
            }
            proofs = [
                ...gateProofs(a),
                ...(first ? [ruleProof(first)]
                : read.proof ? [read.proof]
                : []),
            ]
            return first ?
                    conclude('parked', 'open', {
                        reason: proofs.at(-1)!.detail,
                    })
                :   null
        }
        const stopped = a.action === 'close' ? null : await broken()
        if (stopped) return stopped
        const refused = refusedBy(db, app, finding.id)
        const asks =
            a.action === 'merge' ?
                (alwaysAsks(
                    finding,
                    a.packages.map(({ name }) => name),
                    a.files.flatMap(({ path, patch }) =>
                        (patch ?? '')
                            .split('\n')
                            .filter((line) => /^[+-]/.test(line))
                            .map((text) => ({ path, text })),
                    ),
                ) ?? readAsks)
            :   null
        const reasons = [
            ...holdReasons(finding, policy, true),
            ...(a.action === 'ask' ? [a.reason] : []),
            ...(isDoubted(db, finding.id) ? [DOUBTED] : []),
            ...(refused === null ? [] : [refusedOnce(refused)]),
            ...(asks === null ? [] : [asks]),
        ]
        const sha = a.pull.sha
        const link = { branch: a.headRef, prUrl: a.pull.url }
        if (refused !== null)
            patchChange(db, finding.id, heldFor(refusedBefore(refused)))
        else if (asks !== null) patchChange(db, finding.id, heldFor(asks))
        if (reasons.length > 0)
            return conclude('proposed', 'proposed', {
                reason: reasons.join('; '),
                sha,
                patch: link,
            })
        const stoppedByOwner = (): AttemptResult | null =>
            isStopping(db, finding.id) ?
                conclude('parked', 'open', { reason: 'you stopped it' })
            :   null
        if (a.action === 'close') {
            const taken = stoppedByOwner()
            if (taken) return taken
            const closed = await closeKept(
                env,
                finding,
                { sha, prUrl: a.pull.url, alone: true, watch: false },
                commentFor(a, app),
            )
            if (closed.code !== 0)
                return conclude('proposed', 'proposed', {
                    reason: `the pull request could not be closed: ${(closed.stderr || closed.stdout).trim().slice(0, 200)}`,
                    sha,
                    patch: link,
                })
            const line = auditLine(a, 'closed')
            note(env, finding, 'closed_alone', { attempt: n, reason: line })
            return conclude('merged', 'resolved', {
                sha,
                action: 'closed',
                reason: line,
                patch: { ...link, mergedAlone: true, watch: 'none' },
            })
        }
        const late = (await broken()) ?? stoppedByOwner()
        if (late) return late
        const merged = await mergeKept(env, finding, {
            sha,
            prUrl: a.pull.url,
            alone: true,
            watch: true,
        })
        if ('error' in merged)
            return conclude('proposed', 'proposed', {
                reason: `the merge failed: ${merged.error}`,
                sha,
                patch: link,
            })
        const line = auditLine(a, 'merged')
        note(env, finding, 'merged_alone', {
            attempt: n,
            sha: merged.sha,
            reason: line,
        })
        return conclude('merged', 'merged', {
            sha,
            action: 'merged',
            reason: line,
            patch: {
                ...link,
                mergedSha: merged.sha,
                mergedAt: ctx.now().toISOString(),
                mergedAlone: true,
                watch: 'open',
            },
        })
    } catch (error) {
        if (error instanceof Unjudged && error.away)
            return conclude('parked', 'open', {
                reason: `the owner's rules wait to be read: ${error.message}`,
            })
        if (error instanceof Unjudged)
            patchChange(db, finding.id, ENDINGS.rulesUnjudged)
        return conclude('error', 'open', {
            reason: error instanceof Error ? error.message : String(error),
        })
    }
}

async function botStuck(
    env: FixEnv,
    url: string,
    error: string,
): Promise<Stuck> {
    const stuck = await stuckMerge(env, url, error)
    // Its branch is the bot's, not ours to redo.
    return stuck.kind === 'redo' ?
            { kind: 'stop', ending: ENDINGS.clashingUpdate, reason: error }
        :   stuck
}

export async function approveBotPr(
    env: FixEnv,
    finding: Finding,
    app: App,
    checkWanted: () => void,
): Promise<
    | { ok: true; sha: string | null }
    | { ok: false; reason: string; stuck?: Stuck; withdrawn?: boolean }
> {
    const wanted = evidenceOf(finding)
    const proven = listAttempts(env.db, finding.id).findLast(
        (a) => a.outcome === 'proposed',
    )
    const a = await assess(env, app, Number(wanted.number))
    if (!a && finding.prUrl) {
        const view = await gh(env, [
            'pr',
            'view',
            finding.prUrl,
            '--json',
            'mergeCommit,state',
        ])
        const found =
            view.code === 0 ?
                (JSON.parse(view.stdout) as {
                    state?: string
                    mergeCommit?: { oid?: string } | null
                })
            :   null
        if (found?.mergeCommit?.oid)
            return { ok: true, sha: found.mergeCommit.oid }
        if (found?.state === 'CLOSED')
            return {
                ok: false,
                reason: 'the pull request was closed',
                withdrawn: true,
            }
    }
    if (!a || a.action !== wanted.action) {
        const reason =
            a ?
                `it is not safe any more: ${failedWords(a) || a.reason}`
            :   'the pull request is no longer open'
        return {
            ok: false,
            reason,
            stuck:
                stillSettling(a) ?
                    { kind: 'wait', ending: ENDINGS.stillChecking, reason }
                :   {
                        kind: 'stop',
                        ending: a ? ENDINGS.updateUnsafe : ENDINGS.updateGone,
                        reason,
                    },
        }
    }
    if (proven?.headSha && proven.headSha !== a.pull.sha) {
        transition(env.db, finding.id, 'open', {
            actor: 'runner',
            now: env.ctx.now(),
            action: 'approve_blocked',
            detail: {
                reason: `the pull request changed after it was judged (${proven.headSha.slice(0, 8)} to ${a.pull.sha.slice(0, 8)}); it will be judged again`,
            },
            patch: {
                branch: null,
                prUrl: null,
                attempts: Math.max(0, finding.attempts - 1),
            },
        })
        patchChange(env.db, finding.id, { why: REDO.bot })
        return {
            ok: false,
            reason: 'the pull request changed after it was judged, so it will be judged again',
        }
    }
    if (a.action === 'close') {
        checkWanted()
        const closed = await closeKept(
            env,
            finding,
            { sha: a.pull.sha, prUrl: a.pull.url, alone: false, watch: false },
            commentFor(a, app),
        )
        if (closed.code !== 0)
            return {
                ok: false,
                reason: `the pull request could not be closed: ${(closed.stderr || closed.stdout).trim().slice(0, 200)}`,
            }
        note(env, finding, 'closed', { reason: auditLine(a, 'closed') })
        return { ok: true, sha: null }
    }
    const stuck = await stoppedByRules(env, app, finding, [], () =>
        readPull(env, app, finding, a),
    )
    if (stuck) return { ok: false, reason: stuck.reason, stuck }
    checkWanted()
    const merged = await mergeKept(env, finding, {
        sha: a.pull.sha,
        prUrl: a.pull.url,
        alone: false,
        watch: false,
    })
    if ('error' in merged)
        return {
            ok: false,
            reason: merged.error,
            stuck: await botStuck(env, a.pull.url, merged.error),
        }
    note(env, finding, 'merged', {
        approved: true,
        sha: merged.sha,
        reason: auditLine(a, 'merged'),
    })
    return { ok: true, sha: merged.sha }
}
