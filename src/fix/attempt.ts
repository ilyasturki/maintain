import { mkdir, writeFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { runAgent } from '../agent/run.ts'
import { NIX_HASH_STEP } from '../detectors/deps/nix-hash.ts'
import { refreshNixHashes } from './nix-hash.ts'
import { fixPrompt } from '../agent/prompt.ts'
import { FIX_SCHEMA, type FixVerdict } from '../agent/schema.ts'
import {
    type DiffSummary,
    type Proof,
    insertAttempt,
    updateAttempt,
} from '../core/attempts.ts'
import { recordEvent } from '../core/events.ts'
import { type Finding, getFinding, transition } from '../core/finding.ts'
import { getMeta, setMeta } from '../core/meta.ts'
import {
    type FixLimits,
    loadConfigs,
    resolveFixLimits,
    resolvePolicy,
} from '../core/policy.ts'
import { type App, listApps } from '../core/registry.ts'
import type { FindingState, Outcome, Policy, Tier } from '../core/types.ts'
import { commitMessage, prBody } from './body.ts'
import { branchFor, discardBranch, prepareClone } from './clone.ts'
import {
    checkEligibility,
    isPaused,
    matchesAutoMerge,
    tierDefaults,
} from './eligibility.ts'
import { CI_ENV, FixError, type FixEnv } from './env.ts'
import {
    type Diff,
    type ScanResult,
    computeDiff,
    gateDetector,
    gateNoNew,
    gatePaths,
    gateSecrets,
    gateTests,
    pathPolicyFor,
    scanClone,
} from './gates.ts'
import { gitOut } from './git.ts'
import { acquireLock } from './lock.ts'
import {
    type ProofCommand,
    type ProofRun,
    detectProof,
    displayCommand,
    installDependencies,
    runProof,
    tail,
} from './proof.ts'
import {
    defaultBranchCiRed,
    deleteRemoteBranch,
    fastForwardDefault,
    hasWorkflow,
    mergePullRequest,
    openPullRequest,
    pullRequestChecks,
    pushBranch,
} from './publish.ts'
import { tryRepairs } from './repairs.ts'
import { loadGlobalSettings } from '../daemon/global.ts'
import { buildLimits, buildPrompt } from '../review/build.ts'
import { buildDossier } from '../review/dossier.ts'

export type AttemptResult = {
    findingId: string
    status:
        | 'skipped'
        | 'merged'
        | 'proposed'
        | 'failed_gate'
        | 'agent_failed'
        | 'parked'
        | 'error'
        | 'needs_you'
    reason: string | null
    attempt: number | null
}

class Parked extends Error {
    constructor(
        message: string,
        readonly until: string | null = null,
    ) {
        super(message)
    }
}

class Concluded extends Error {}

const AGENT_MODEL = 'sonnet'
const DAY = 24 * 60 * 60 * 1000

export function parkedUntil(env: FixEnv): string | null {
    const until = getMeta(env.db, 'fix_parked_until')
    return until && Date.parse(until) > env.ctx.now().getTime() ? until : null
}

export function appById(env: FixEnv, id: string): App {
    const app = listApps(env.db).find((a) => a.id === id)
    if (!app) throw new FixError(`no app ${id}`)
    return app
}

export function note(
    env: FixEnv,
    finding: Finding,
    action: string,
    detail: unknown = null,
    actor: 'runner' | 'agent' = 'runner',
): void {
    recordEvent(env.db, {
        ts: env.ctx.now().toISOString(),
        appId: finding.appId,
        findingId: finding.id,
        actor,
        action,
        detail: detail as never,
    })
}

function moveToFixing(env: FixEnv, finding: Finding): Finding {
    const now = env.ctx.now()
    let current = finding
    const step = (to: FindingState, viaFix = false): void => {
        current = transition(env.db, current.id, to, {
            actor: 'runner',
            now,
            viaFix,
        })
    }
    if (current.state === 'gave_up') step('open', true)
    if (current.state === 'open' || current.state === 'needs_you')
        step('queued')
    step('fixing')
    return current
}

export async function attemptFix(
    env: FixEnv,
    findingId: string,
    options: { force?: boolean } = {},
): Promise<AttemptResult> {
    const { db, ctx } = env
    const finding = getFinding(db, findingId)
    if (!finding) throw new FixError(`no finding ${findingId}`)
    const skipped = (reason: string): AttemptResult => ({
        findingId,
        status: 'skipped',
        reason,
        attempt: null,
    })
    const app = appById(env, finding.appId)
    const { policy, tier, modeChosen } = await resolvePolicy(
        ctx,
        app,
        env.configDir,
        tierDefaults,
    )
    if (!modeChosen && !options.force)
        return skipped('no mode chosen yet: `maintain mode`')
    const review = (await loadGlobalSettings(ctx, env.configDir)).review
    const resolved = await resolveFixLimits(ctx, app, env.configDir)
    const limits =
        finding.fix === 'feature' ? buildLimits(resolved, review) : resolved
    const eligible = checkEligibility(
        db,
        ctx.now(),
        app,
        finding,
        policy,
        limits,
        options.force ?? false,
        review,
    )
    if (!eligible.ok) return skipped(eligible.reason)
    if (finding.fix !== 'deterministic' && parkedUntil(env))
        return skipped(`the agent queue is parked until ${parkedUntil(env)}`)
    const lock = acquireLock(`${env.home}/work/${app.id}.lock`, ctx.now())
    if (!lock) return skipped('another attempt is running on this app')
    try {
        return await runLocked(
            env,
            finding,
            app,
            policy,
            tier,
            limits,
            eligible.budgetUsd,
        )
    } finally {
        lock.release()
    }
}

async function runLocked(
    env: FixEnv,
    initial: Finding,
    app: App,
    policy: Policy,
    tier: Tier,
    limits: FixLimits,
    budgetUsd: number,
): Promise<AttemptResult> {
    const { db, ctx } = env
    const { repo } = await loadConfigs(ctx, app, env.configDir)
    const how = initial.fix === 'agent' || !initial.recipe ? 'agent' : 'recipe'
    const intent = initial.intent
    const finding = moveToFixing(env, initial)
    const n = insertAttempt(db, {
        findingId: finding.id,
        how,
        startedAt: ctx.now().toISOString(),
    })
    note(env, finding, 'fix_started', {
        attempt: n,
        how,
        tier,
        mode: policy.mode,
        intent,
    })
    const branch = branchFor(finding.kind, finding.id)
    const proofs: Proof[] = []
    let cost = 0
    let session: string | null = null
    let diffSummary: DiffSummary | null = null
    let dir = ''
    let base = ''
    let headSha: string | null = null
    let prepared = false

    const save = (): void =>
        updateAttempt(db, finding.id, n, {
            proofs,
            costUsd: cost || null,
            agentSession: session,
            diff: diffSummary,
            baseSha: base || null,
            branch,
        })
    const add = (proof: Proof): Proof => {
        proofs.push(proof)
        note(env, finding, proof.ok ? 'proof_passed' : 'proof_failed', {
            attempt: n,
            name: proof.name,
            detail: proof.detail.slice(0, 500),
        })
        save()
        return proof
    }
    const checkPause = (): void => {
        const paused = isPaused(db, app.id)
        if (paused) throw new Parked(paused)
    }

    const conclude = async (
        outcome: Outcome,
        to: FindingState,
        detail: {
            reason?: string
            error?: string
            hold?: boolean
            patch?: Parameters<typeof transition>[3]['patch']
        } = {},
    ): Promise<AttemptResult> => {
        if (prepared && outcome !== 'merged' && outcome !== 'proposed')
            await discardBranch(env, dir, branch, base)
        const counted = outcome !== 'parked'
        const attempts = finding.attempts + (counted ? 1 : 0)
        let state = to
        if (state === 'open' && counted && attempts >= policy.maxAttempts)
            state = 'gave_up'
        updateAttempt(db, finding.id, n, {
            finishedAt: ctx.now().toISOString(),
            outcome,
            error: detail.error ?? detail.reason ?? null,
            proofs,
            costUsd: cost || null,
            agentSession: session,
            diff: diffSummary,
            baseSha: base || null,
            headSha,
            branch:
                outcome === 'merged' || outcome === 'proposed' ? branch : null,
        })
        transition(db, finding.id, state, {
            actor: 'runner',
            now: ctx.now(),
            action:
                outcome === 'merged' || outcome === 'proposed' ?
                    outcome
                :   `fix_${outcome}`,
            detail: {
                attempt: n,
                ...(detail.reason ? { reason: detail.reason } : {}),
            },
            patch: { attempts, ...detail.patch },
        })
        const status: AttemptResult['status'] =
            (
                state === 'needs_you'
                && outcome !== 'merged'
                && outcome !== 'proposed'
            ) ?
                'needs_you'
            :   outcome
        return {
            findingId: finding.id,
            status,
            reason: detail.reason ?? detail.error ?? null,
            attempt: n,
        }
    }

    try {
        checkPause()
        const prep = await prepareClone(env, app, branch)
        dir = prep.dir
        base = prep.base
        prepared = true
        note(env, finding, 'clone_ready', { attempt: n, branch, base })

        const command: ProofCommand = await detectProof(ctx, dir, repo.verify)
        const verifyText = displayCommand(command.argv)
        const timeout = limits.proofTimeoutMinutes * 60_000
        const detector = env.detectors.find((d) => d.id === finding.detector)

        const install = await installDependencies(ctx, dir, timeout)
        if (install)
            add({
                name: 'install',
                ok: install.ok,
                detail:
                    install.ok ?
                        'dependencies installed in the clone'
                    :   `installing dependencies failed:\n${tail(install.output, 8)}`,
                durationMs: install.durationMs,
            })

        let baseline: ProofRun | null = null
        if (command.strength === 'none')
            add({
                name: 'baseline',
                ok: true,
                detail: 'no proof command found for this app: a fix can be proposed, never merged alone',
                durationMs: 0,
            })
        else {
            baseline = await runProof(ctx, command, dir, timeout)
            add({
                name: 'baseline',
                ok: baseline.ok,
                detail:
                    baseline.ok ?
                        `${verifyText} passes on the untouched base${baseline.passed !== null ? ` (${baseline.passed} tests)` : ''}`
                    :   `${verifyText} fails on the untouched base:\n${tail(baseline.output, 12)}`,
                durationMs: baseline.durationMs,
            })
            if (
                baseline.ok
                && baseline.passed === 0
                && command.strength === 'strong'
            )
                command.strength = 'weak'
            if (!baseline.ok && finding.detector !== 'ci/red')
                return await conclude('failed_gate', 'needs_you', {
                    reason: 'the app is already failing its own checks',
                })
        }
        let mergeBlocked: string | null = null
        if (app.remote) {
            const ci = await defaultBranchCiRed(env, app, dir)
            if (!ci.known) mergeBlocked = ci.detail
            else if (ci.red && !finding.detector.startsWith('ci/'))
                mergeBlocked = 'the default branch CI is red'
            add({
                name: 'baseline:ci',
                ok: true,
                detail: ci.detail,
                durationMs: 0,
            })
        }
        await gitOut(env, dir, ['reset', '--hard', '-q'])
        await gitOut(env, dir, ['clean', '-fdq'])
        const before: ScanResult = await scanClone(ctx, env.detectors, app, dir)
        checkPause()

        const extraPaths: string[] = []
        let summary: string | null = null
        const dossierText =
            finding.fix === 'feature' ?
                (
                    await buildDossier(ctx, db, {
                        appId: app.id,
                        dir,
                        ref: base,
                        now: ctx.now(),
                    })
                ).text
            :   ''
        const runAgentStep = async (
            failure?: string,
        ): Promise<'ok' | AttemptResult> => {
            const prior = await previousReason(env, finding.id)
            const pathPolicy = pathPolicyFor(finding, true, [])
            const bashRule = verifyText ? [`Bash(${verifyText}:*)`] : []
            const result = await runAgent<FixVerdict>(ctx, {
                cwd: dir,
                prompt:
                    finding.fix === 'feature' ?
                        buildPrompt({
                            finding,
                            dossier: dossierText,
                            paths: pathPolicy.allowed,
                            verify:
                                verifyText
                                || 'none: there is no check command, do not run anything',
                        })
                    :   fixPrompt({
                            finding,
                            verify:
                                verifyText
                                || 'none: there is no check command, do not run anything',
                            paths: pathPolicy.allowed,
                            failure,
                            previous: prior ?? undefined,
                        }),
                schema: FIX_SCHEMA,
                budgetUsd: Math.max(0.01, budgetUsd - cost),
                timeoutMs: env.agentTimeoutMs ?? 15 * 60_000,
                allowedTools: [
                    'Read',
                    'Edit',
                    'Write',
                    'Glob',
                    'Grep',
                    ...bashRule,
                ],
                model: AGENT_MODEL,
                bin: env.claudeBin,
            })
            cost += result.costUsd
            session = result.sessionId ?? session
            note(
                env,
                finding,
                'agent_finished',
                {
                    attempt: n,
                    ok: result.ok,
                    limited: result.limited,
                    costUsd: result.costUsd,
                    denials: result.permissionDenials.length,
                    status: result.structured?.status ?? null,
                },
                'agent',
            )
            if (result.limited) {
                const until =
                    result.limitResetAt
                    ?? new Date(ctx.now().getTime() + 30 * 60_000).toISOString()
                setMeta(db, 'fix_parked_until', until)
                throw new Parked(
                    `the agent hit its usage limit until ${until}`,
                    until,
                )
            }
            if (!result.ok) {
                add({
                    name: 'agent',
                    ok: false,
                    detail: result.error ?? 'the agent failed',
                    durationMs: 0,
                })
                return await conclude('agent_failed', 'open', {
                    reason: result.error ?? 'the agent failed',
                })
            }
            const verdict = result.structured as FixVerdict
            summary = verdict.summary
            add({
                name: 'agent',
                ok: verdict.status === 'fixed',
                detail: `${verdict.status}: ${verdict.summary} (${result.permissionDenials.length} denied calls, ${result.costUsd.toFixed(2)} $)`,
                durationMs: 0,
            })
            if (verdict.status !== 'fixed')
                return await conclude(
                    'agent_failed',
                    verdict.status === 'needs_human' ? 'needs_you' : 'open',
                    {
                        reason: `the agent says ${verdict.status}: ${verdict.summary}`,
                    },
                )
            return 'ok'
        }

        if (how === 'recipe') {
            for (const { path, content } of finding.recipe?.writes ?? []) {
                const target = resolve(dir, path)
                if (!target.startsWith(`${resolve(dir)}/`))
                    throw new FixError(
                        `the recipe writes outside the repo: ${path}`,
                    )
                await mkdir(dirname(target), { recursive: true })
                await writeFile(target, content)
            }
            for (const argv of finding.recipe?.commands ?? []) {
                if (argv[0] === NIX_HASH_STEP) {
                    const step = await refreshNixHashes(
                        ctx,
                        dir,
                        argv.slice(1),
                        timeout,
                        CI_ENV,
                    )
                    add({
                        name: 'apply',
                        ok: step.ok,
                        detail: step.detail,
                        durationMs: 0,
                    })
                    if (step.ok) continue
                    return await conclude('failed_gate', 'open', {
                        reason: 'the nix hash could not be refreshed',
                    })
                }
                const run = await ctx.exec(argv[0] as string, argv.slice(1), {
                    cwd: dir,
                    env: CI_ENV,
                    timeoutMs: timeout,
                    group: true,
                })
                if (run.code !== 0) {
                    add({
                        name: 'apply',
                        ok: false,
                        detail: `${argv.join(' ')} failed:\n${tail(`${run.stdout}\n${run.stderr}`, 12)}`,
                        durationMs: 0,
                    })
                    return await conclude('failed_gate', 'open', {
                        reason: `the recipe command ${argv[0]} failed`,
                    })
                }
            }
            add({
                name: 'apply',
                ok: true,
                detail: `the recipe wrote ${finding.recipe?.writes?.length ?? 0} files and ran ${finding.recipe?.commands.length ?? 0} commands`,
                durationMs: 0,
            })
        } else {
            const step = await runAgentStep()
            if (step !== 'ok') return step
        }
        checkPause()

        const stage = async (): Promise<Diff> => {
            const head = (
                await gitOut(env, dir, ['symbolic-ref', '-q', 'HEAD'])
            ).trim()
            if (head !== `refs/heads/${branch}`)
                throw new FixError(`the work left the branch ${branch}`)
            await gitOut(env, dir, ['reset', '--soft', base])
            await gitOut(env, dir, ['add', '-A'])
            return computeDiff(env, dir, base)
        }
        let diff: Diff
        try {
            diff = await stage()
        } catch (error) {
            add({
                name: 'apply',
                ok: false,
                detail: (error as Error).message,
                durationMs: 0,
            })
            return await conclude('failed_gate', 'open', {
                reason: (error as Error).message,
            })
        }
        if (diff.changes.length === 0) {
            add({
                name: 'apply',
                ok: false,
                detail: 'the fix changed nothing',
                durationMs: 0,
            })
            return await conclude('failed_gate', 'open', {
                reason: 'the fix changed nothing',
            })
        }

        let after: ProofRun | null = null
        if (command.strength !== 'none') {
            after = await runProof(ctx, command, dir, timeout)
            let repairs = 0
            let agentRepaired = false
            while (!after.ok && !after.timedOut) {
                const repair =
                    repairs < 3 ?
                        await tryRepairs(env, after.output, dir)
                    :   null
                if (repair) {
                    repairs++
                    extraPaths.push(...repair.files)
                    add({
                        name: `repair:${repair.rule}`,
                        ok: true,
                        detail: repair.detail,
                        durationMs: 0,
                    })
                    await gitOut(env, dir, ['add', '-A'])
                    after = await runProof(ctx, command, dir, timeout)
                    continue
                }
                if (how === 'recipe' && !agentRepaired && budgetUsd > 0) {
                    agentRepaired = true
                    const step = await runAgentStep(tail(after.output, 40))
                    if (step !== 'ok') return step
                    diff = await stage()
                    after = await runProof(ctx, command, dir, timeout)
                    continue
                }
                break
            }
            diff = await computeDiff(env, dir, base)
        }
        diffSummary = diff.summary
        checkPause()

        const pathGate = gatePaths(
            diff,
            finding,
            pathPolicyFor(
                finding,
                how === 'agent' || proofs.some((p) => p.name === 'agent'),
                extraPaths,
            ),
            limits,
        )
        const staticGates = [
            add(pathGate),
            add(gateTests(diff)),
            add(gateSecrets(diff)),
        ]
        const skip = (name: string): Proof =>
            add({
                name,
                ok: false,
                detail: 'not run: an earlier gate failed',
                durationMs: 0,
            })
        let green = staticGates.every((g) => g.ok)
        let afterScan: ScanResult | null = null
        if (!green) {
            skip('gate:proof')
            skip('gate:detector-clean')
            skip('gate:no-new-findings')
        } else {
            let proofOk = true
            let proofDetail = 'no proof command: nothing could be run'
            if (after && baseline) {
                proofOk = after.ok
                proofDetail =
                    after.ok ? `${verifyText} passes`
                    : after.timedOut ? `${verifyText} timed out`
                    : `${verifyText} fails:\n${tail(after.output, 12)}`
                if (
                    after.ok
                    && baseline.passed !== null
                    && after.passed !== null
                ) {
                    if (after.passed < baseline.passed) {
                        proofOk = false
                        proofDetail = `fewer tests pass than at baseline (${after.passed} against ${baseline.passed})`
                    } else
                        proofDetail += `, ${after.passed} tests pass (baseline ${baseline.passed})`
                }
                if (after.ok && after.warnings > baseline.warnings)
                    proofDetail += `; ${after.warnings - baseline.warnings} new warnings against the baseline`
            } else if (after && !baseline) {
                proofOk = after.ok
                proofDetail =
                    after.ok ? `${verifyText} passes` : `${verifyText} fails`
            }
            add({
                name: 'gate:proof',
                ok: proofOk,
                detail: proofDetail,
                durationMs: after?.durationMs ?? 0,
            })
            afterScan = await scanClone(ctx, env.detectors, app, dir)
            const fixedKey = detector ? await fingerprintKey(app, finding) : ''
            add(gateDetector(finding, afterScan, fixedKey))
            add(gateNoNew(before, afterScan))
            green = proofs
                .filter((p) => p.name.startsWith('gate:'))
                .every((p) => p.ok)
        }
        if (!green) {
            const red = proofs
                .filter((p) => p.name.startsWith('gate:') && !p.ok)
                .map((p) => p.name)
            return await conclude('failed_gate', 'open', {
                reason: `gates red: ${red.join(', ')}`,
            })
        }
        checkPause()

        const workflow = await hasWorkflow(env, dir)
        const watch = Boolean(app.remote) && workflow
        const reasons: string[] = []
        if (finding.watcher === 'review')
            reasons.push(
                'a finding from the review is never merged without the owner',
            )
        if (policy.mode !== 'auto')
            reasons.push(`the policy mode is ${policy.mode}`)
        if (!matchesAutoMerge(policy.autoMerge, finding))
            reasons.push('this kind is not in autoMerge')
        if (command.strength !== 'strong')
            reasons.push(`the proof is ${command.strength}`)
        if (mergeBlocked) reasons.push(mergeBlocked)
        const mergeNote =
            reasons.length === 0 ?
                'Eligible to merge alone when the checks of this pull request are green.'
            :   `Waits for the owner: ${reasons.join('; ')}.`
        const body = prBody({
            finding,
            how: proofs.some((p) => p.name === 'agent') ? 'agent' : 'recipe',
            proofs,
            diff: diff.summary,
            branch,
            base,
            hasWatch: watch,
            mergeNote,
            summary,
            verify: verifyText,
        })
        await gitOut(env, dir, [
            'commit',
            '-q',
            '-m',
            commitMessage(finding),
            ...(finding.watcher === 'review' ? ['-m', body] : []),
        ])
        headSha = await gitOut(env, dir, ['rev-parse', 'HEAD'])
        note(env, finding, 'committed', { attempt: n, sha: headSha })

        const pushError = await pushBranch(env, app, dir, branch)
        if (pushError) {
            add({
                name: 'publish',
                ok: false,
                detail: `push failed: ${pushError}`,
                durationMs: 0,
            })
            return await conclude('error', 'open', {
                error: `push failed: ${pushError}`,
            })
        }
        note(env, finding, 'branch_pushed', { attempt: n, branch })

        if (finding.watcher === 'review')
            note(env, finding, 'proposal_body', { attempt: n, body })
        let prUrl: string | null = null
        if (app.remote) {
            const pr = await openPullRequest(
                env,
                app,
                dir,
                branch,
                commitMessage(finding),
                body,
            )
            if ('error' in pr) {
                add({
                    name: 'publish',
                    ok: false,
                    detail: `pull request failed: ${pr.error}`,
                    durationMs: 0,
                })
                return await conclude('error', 'needs_you', {
                    error: `the branch is pushed but the pull request failed: ${pr.error}`,
                    patch: { branch },
                })
            }
            prUrl = pr.url
            note(env, finding, 'pr_opened', { attempt: n, url: prUrl })
            updateAttempt(db, finding.id, n, { prUrl })
        }

        if (reasons.length > 0)
            return await conclude('proposed', 'proposed', {
                reason: reasons.join('; '),
                patch: { branch, prUrl },
            })

        let mergedSha: string
        if (app.remote && prUrl) {
            const checks = await pullRequestChecks(env, dir, prUrl, workflow)
            add({
                name: 'pr-checks',
                ok: checks === 'green' || checks === 'none',
                detail:
                    checks === 'none' ?
                        'the repository has no workflow'
                    :   `the pull request checks are ${checks}`,
                durationMs: 0,
            })
            if (checks === 'red' || checks === 'timeout')
                return await conclude('proposed', 'proposed', {
                    reason: `the pull request checks are ${checks}`,
                    patch: { branch, prUrl },
                })
            checkPause()
            const merged = await mergePullRequest(env, dir, prUrl)
            if ('error' in merged)
                return await conclude('proposed', 'proposed', {
                    reason: `the merge failed: ${merged.error}`,
                    patch: { branch, prUrl },
                })
            mergedSha = merged.sha
        } else {
            checkPause()
            const forward = await fastForwardDefault(env, app, dir, branch)
            if (!forward.ok)
                return await conclude('error', 'needs_you', {
                    error: `${forward.reason}. Run: ${forward.command}`,
                    patch: { branch },
                })
            mergedSha = forward.sha
            await deleteRemoteBranch(env, app, dir, branch)
        }
        note(env, finding, 'merged_alone', {
            attempt: n,
            sha: mergedSha,
            watch,
        })
        return await conclude('merged', 'merged', {
            patch: {
                branch,
                prUrl,
                mergedSha,
                mergedAt: ctx.now().toISOString(),
                mergedAlone: true,
                watch: watch ? 'open' : 'none',
            },
        })
    } catch (error) {
        if (error instanceof Concluded) throw error
        if (error instanceof Parked)
            return await conclude('parked', 'open', { reason: error.message })
        const message = error instanceof Error ? error.message : String(error)
        return await conclude('error', 'open', { error: message })
    }
}

async function fingerprintKey(app: App, finding: Finding): Promise<string> {
    const { fingerprint } = await import('../core/finding.ts')
    return fingerprint(app.id, finding.detector, finding.kind, finding.subject)
}

export async function previousReason(
    env: FixEnv,
    findingId: string,
): Promise<string | null> {
    const rows = env.db
        .query<{ action: string; detail: string }, [string]>(
            `SELECT action, detail FROM events WHERE finding_id = ? AND action IN ('reject', 'undo', 'reverted_by_watch') ORDER BY id DESC LIMIT 3`,
        )
        .all(findingId)
    const reasons = rows
        .map((row) => {
            const detail = JSON.parse(row.detail) as { reason?: string } | null
            return detail?.reason ? `${row.action}: ${detail.reason}` : null
        })
        .filter(Boolean)
    return reasons.length ? reasons.join('\n') : null
}

export { DAY }
