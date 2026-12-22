import { isCopy } from '../core/copies.ts'
import { resolveInside } from '../core/inside.ts'
import { mkdir, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { runRecorded } from '../agent/record.ts'
import {
    NIX_HASH_SCRIPT_STEP,
    NIX_HASH_STEP,
} from '../detectors/deps/nix-hash.ts'
import { refreshNixHashes, runHashScript } from './nix-hash.ts'
import { fixPrompt } from '../agent/prompt.ts'
import { FIX_SCHEMA, type FixVerdict } from '../agent/schema.ts'
import {
    type DiffSummary,
    type Proof,
    insertAttempt,
    updateAttempt,
} from '../core/attempts.ts'
import {
    askQuestion,
    lastQuestion,
    getChange,
    patchChange,
    recordState,
    setStep,
} from '../core/changes.ts'
import type { Db } from '../core/db.ts'
import { recordEvent } from '../core/events.ts'
import {
    type Finding,
    getFinding,
    setIntent,
    transition,
    waitsForOwner,
} from '../core/finding.ts'
import { engineReady } from '../agent/select.ts'
import { aiStop, overShare } from '../core/allowance.ts'
import { setMeta } from '../core/meta.ts'
import {
    type FixLimits,
    loadConfigs,
    resolveFixLimits,
    resolvePolicy,
} from '../core/policy.ts'
import { type App, listApps } from '../core/registry.ts'
import type { FindingState, Outcome, Policy, Tier } from '../core/types.ts'
import { commitMessage, prBody } from './body.ts'
import { branchFor, discardBranch, prepareClone, targetApp } from './clone.ts'
import { checkEligibility, isPaused, tierDefaults } from './eligibility.ts'
import { CI_ENV, FixError, type FixEnv } from './env.ts'
import { cloneCtx, sandboxActive, sandboxRefusal } from './sandbox.ts'
import { decide } from './verdict.ts'
import { vulnerableNames } from '../detectors/security/vuln.ts'
import { detectorsFor } from '../jobs/detector.ts'
import { gateWords, runGates } from './verify.ts'
import {
    type Diff,
    type ScanResult,
    computeDiff,
    pathPolicyFor,
    scanClone,
} from './gates.ts'
import { gitOut } from './git.ts'
import { acquireLock } from './lock.ts'
import {
    type ProofCommand,
    type ProofRun,
    detectProof,
    failsBefore,
    proofFocus,
    displayCommand,
    installDependencies,
    runProof,
    tail,
} from './proof.ts'
import { runCheck } from '../review/check.ts'
import type { Check } from '../review/types.ts'
import {
    defaultBranchCiRed,
    checkedOutAt,
    deleteRemoteBranch,
    fastForwardDefault,
    hasWorkflow,
    mergePullRequest,
    openPullRequest,
    checksWords,
    pullRequestChecks,
    pushBranch,
} from './publish.ts'
import { runMergePr } from './merge-pr.ts'
import { type LockfileCheck, refreshAfterAgent } from './reinstall.ts'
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

export const AGENT_MODEL = 'sonnet'
const DAY = 24 * 60 * 60 * 1000

export function parkedUntil(env: FixEnv): string | null {
    return aiStop(env.db, env.ctx.now())?.until ?? null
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

// Starting the work consumed the owner's retry: a stop or pause must not lose it.
export function keepRetry(env: FixEnv, id: string): void {
    const now = env.ctx.now()
    setIntent(env.db, id, 'fix', { actor: 'runner', now })
    recordState(env.db, id, now)
}

function moveToFixing(env: FixEnv, finding: Finding): Finding {
    const now = env.ctx.now()
    let current = finding
    const asked = finding.intent === 'fix'
    const step = (to: FindingState, viaFix = false): void => {
        current = transition(env.db, current.id, to, {
            actor: 'runner',
            now,
            viaFix,
            ...(asked ? { patch: { hold: false } } : {}),
        })
    }
    if (current.state === 'gave_up') step('open', true)
    if (current.state === 'open' || current.state === 'needs_you')
        step('queued')
    step('fixing')
    return current
}

// Agent budget held by running attempts, so two apps cannot both spend what is left.
const promised = new WeakMap<Db, number>()
const promise = (db: Db, usd: number): void =>
    void promised.set(db, (promised.get(db) ?? 0) + usd)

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
    const app = targetApp(appById(env, finding.appId), finding)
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
        promised.get(db),
    )
    if (!eligible.ok) return skipped(eligible.reason)
    const held =
        finding.fix === 'agent' || finding.fix === 'feature' ?
            eligible.budgetUsd
        :   0
    promise(db, held)
    try {
        return await startAttempt(
            env,
            finding,
            app,
            policy,
            tier,
            limits,
            eligible.budgetUsd,
        )
    } finally {
        promise(db, -held)
    }
}

async function startAttempt(
    env: FixEnv,
    finding: Finding,
    app: App,
    policy: Policy,
    tier: Tier,
    limits: FixLimits,
    budgetUsd: number,
): Promise<AttemptResult> {
    const { db, ctx } = env
    const skipped = (reason: string): AttemptResult => ({
        findingId: finding.id,
        status: 'skipped',
        reason,
        attempt: null,
    })
    if (
        (finding.fix === 'agent' || finding.fix === 'feature')
        && parkedUntil(env)
    )
        return skipped(`the agent queue is parked until ${parkedUntil(env)}`)
    if (
        finding.watcher === 'review'
        && finding.fix === 'agent'
        && app.focus
        && overShare(db, app.id, ctx.now())
    )
        return skipped('this app has used its share of the week')
    if (
        (finding.fix === 'agent' || finding.fix === 'feature')
        && !(await engineReady(env))
    )
        return skipped('the AI is not connected')
    const refusal = await sandboxRefusal(env)
    if (refusal) {
        if (!hasEvent(env, finding.id, 'needs_sandbox'))
            note(env, finding, 'needs_sandbox', { reason: refusal })
        return skipped(refusal)
    }
    const lock = acquireLock(`${env.home}/work/${app.id}.lock`, ctx.now())
    if (!lock) return skipped('another attempt is running on this app')
    try {
        const fresh = getFinding(db, finding.id)
        if (fresh?.state !== finding.state || fresh.intent !== finding.intent)
            return skipped('it changed while it waited its turn')
        if (finding.fix === 'merge-pr') {
            const result = await runMergePr(env, finding, app, policy, (f) =>
                moveToFixing(env, f),
            )
            recordState(db, finding.id, ctx.now())
            return result
        }
        return await runLocked(
            env,
            finding,
            app,
            policy,
            tier,
            limits,
            budgetUsd,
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
    const enter = (name: Parameters<typeof setStep>[2]): void =>
        setStep(db, finding, name, ctx.now())
    enter('understanding')
    patchChange(db, finding.id, {
        failure: null,
        failureNext: null,
        retryAt: null,
    })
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
        if (env.signal?.aborted)
            throw new Parked(isPaused(db, app.id) ?? 'the work was stopped')
        const paused = isPaused(db, app.id)
        if (paused) throw new Parked(paused)
    }

    const prove = async (
        ...args: Parameters<typeof runProof>
    ): Promise<ProofRun> => {
        const run = await runProof(...args)
        if (env.signal?.aborted) checkPause()
        return run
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
        const counted = outcome !== 'parked' && outcome !== 'question'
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
        if (state === 'open' && counted)
            patchChange(db, finding.id, {
                retryAt: new Date(
                    ctx.now().getTime() + limits.backoffMinutes * 60_000,
                ).toISOString(),
            })
        if (outcome !== 'question') recordState(db, finding.id, ctx.now())
        const status: AttemptResult['status'] =
            (
                outcome === 'question'
                || (state === 'needs_you'
                    && outcome !== 'merged'
                    && outcome !== 'proposed')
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

        const sandbox = await sandboxActive(env)
        const recipeNetwork =
            how === 'recipe' && finding.recipe?.network === true
        const proofCtx = cloneCtx(env, { network: recipeNetwork, sandbox })
        const installCtx = cloneCtx(env, { network: true, sandbox })
        const command: ProofCommand = await detectProof(
            ctx,
            dir,
            repo.verify,
            app.stacks,
            proofFocus(finding),
        )
        const verifyText = displayCommand(command.argv)
        const timeout = limits.proofTimeoutMinutes * 60_000

        const install = await installDependencies(installCtx, dir, timeout)
        checkPause()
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
                detail: 'not run: no proof command found for this app, so a fix can be proposed but never merged alone',
                durationMs: 0,
                level: 'not-run',
            })
        else {
            baseline = await prove(proofCtx, command, dir, timeout)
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
            if (!baseline.ok && !failsBefore(finding.detector))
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
        const bug =
            finding.watcher === 'review' ?
                (finding.evidence as { check?: Check } | null)?.check
            :   undefined
        const bugSeen =
            bug !== undefined && (await runCheck(env, dir, bug)) === 'seen'
        await gitOut(env, dir, ['reset', '--hard', '-q'])
        await gitOut(env, dir, ['clean', '-fdq'])
        const detectors = await detectorsFor(env, finding)
        const before: ScanResult = await scanClone(ctx, detectors, app, dir)
        checkPause()

        const extraPaths: string[] = []
        let agentTouched = how === 'agent'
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
        let lockfile: LockfileCheck | null = null
        const refreshManifests = async (): Promise<void> => {
            const result = await refreshAfterAgent(
                env,
                installCtx,
                dir,
                timeout,
            )
            if (!result) return
            lockfile = result
            add({
                name: 'reinstall',
                ok: result.ok,
                detail: result.detail,
                durationMs: result.durationMs,
            })
        }
        const runAgentStep = async (
            failure?: string,
        ): Promise<'ok' | AttemptResult> => {
            const prior = await previousReason(env, finding.id)
            agentTouched = true
            const pathPolicy = pathPolicyFor(finding, how, extraPaths)
            const question = lastQuestion(db, finding.id)
            const answered = question?.answer ? question : null
            enter('changing')
            const result = await runRecorded<FixVerdict>(
                env,
                {
                    appId: app.id,
                    changeId: finding.id,
                    purpose: finding.fix === 'feature' ? 'build' : 'fix',
                },
                {
                    cwd: dir,
                    prompt:
                        finding.fix === 'feature' ?
                            buildPrompt({
                                finding,
                                asked: getChange(db, finding.id).asked,
                                answered,
                                dossier: dossierText,
                                paths: pathPolicy.allowed,
                            })
                        :   fixPrompt({
                                finding,
                                paths: pathPolicy.allowed,
                                failure,
                                previous: prior ?? undefined,
                                answered,
                            }),
                    schema: FIX_SCHEMA,
                    budgetUsd: Math.max(0.01, budgetUsd - cost),
                    timeoutMs: env.agentTimeoutMs ?? 15 * 60_000,
                    access: 'edit',
                    model: AGENT_MODEL,
                },
            )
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
            checkPause()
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
            if (verdict.status === 'needs_human') {
                const asked = await conclude('question', 'needs_you', {
                    reason: `the agent asks: ${verdict.summary}`,
                })
                askQuestion(db, finding.id, verdict.summary, [], ctx.now())
                return asked
            }
            if (verdict.status !== 'fixed')
                return await conclude('agent_failed', 'open', {
                    reason: `the agent says ${verdict.status}: ${verdict.summary}`,
                })
            await refreshManifests()
            return 'ok'
        }

        if (how === 'recipe') {
            enter('changing')
            for (const { path, content } of finding.recipe?.writes ?? []) {
                const target = resolveInside(dir, path)
                if (!target)
                    throw new FixError(
                        `the recipe writes outside the repo: ${path}`,
                    )
                await mkdir(dirname(target), { recursive: true })
                await writeFile(target, content)
            }
            const recipeCtx = cloneCtx(env, {
                network: finding.recipe?.network === true,
                sandbox,
            })
            const apply = async (commands: string[][]) => {
                let hashByScript = false
                for (const argv of commands) {
                    if (argv[0] === NIX_HASH_SCRIPT_STEP) {
                        const step = await runHashScript(
                            cloneCtx(env, { network: true, sandbox }),
                            dir,
                            argv.slice(1),
                            timeout,
                            CI_ENV,
                        )
                        checkPause()
                        hashByScript = step.ok
                        add({
                            name: 'apply',
                            ok: true,
                            detail: step.detail,
                            durationMs: 0,
                        })
                        continue
                    }
                    if (argv[0] === NIX_HASH_STEP && hashByScript) continue
                    if (argv[0] === NIX_HASH_STEP) {
                        const step = await refreshNixHashes(
                            cloneCtx(env, { network: true, sandbox }),
                            dir,
                            argv.slice(1),
                            timeout,
                            CI_ENV,
                        )
                        checkPause()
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
                    const run = await recipeCtx.exec(
                        argv[0] as string,
                        argv.slice(1),
                        {
                            cwd: dir,
                            env: CI_ENV,
                            timeoutMs: timeout,
                            group: true,
                        },
                    )
                    checkPause()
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
                return null
            }
            const failed = await apply(finding.recipe?.commands ?? [])
            if (failed) return failed
            let ran = finding.recipe?.commands.length ?? 0
            if (finding.detector === 'security/vuln') {
                const detector = detectors.find(
                    (d) => d.id === finding.detector,
                )
                const cloneApp: App = { ...app, path: dir }
                const remaining = async () =>
                    (await detector?.run(cloneApp, ctx).catch(() => []))?.find(
                        (raw) =>
                            raw.kind === finding.kind
                            && raw.subject === finding.subject,
                    )
                const left = await remaining()
                if (left) {
                    const names = vulnerableNames(left)
                    if (left.recipe) {
                        add({
                            name: 'retarget',
                            ok: true,
                            detail: `${names} still has known problems after the update: trying the newer fixed versions`,
                            durationMs: 0,
                        })
                        const again = await apply(left.recipe.commands)
                        if (again) return again
                        ran += left.recipe.commands.length
                    }
                    if (!left.recipe || (await remaining()))
                        return await conclude('failed_gate', 'open', {
                            reason: `no clean version of ${names} within this major`,
                        })
                }
            }
            add({
                name: 'apply',
                ok: true,
                detail: `the recipe wrote ${finding.recipe?.writes?.length ?? 0} files and ran ${ran} commands`,
                durationMs: 0,
            })
            if (finding.detector.startsWith('security/vuln'))
                await refreshManifests()
        } else {
            const made = await runAgentStep()
            if (made !== 'ok') return made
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

        enter('checking')
        let after: ProofRun | null = null
        if (command.strength !== 'none') {
            after = await prove(proofCtx, command, dir, timeout)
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
                    after = await prove(proofCtx, command, dir, timeout)
                    continue
                }
                if (
                    how === 'recipe'
                    && !agentRepaired
                    && budgetUsd > 0
                    && !parkedUntil(env)
                ) {
                    agentRepaired = true
                    const made = await runAgentStep(tail(after.output, 40))
                    if (made !== 'ok') return made
                    enter('checking')
                    diff = await stage()
                    after = await prove(proofCtx, command, dir, timeout)
                    continue
                }
                break
            }
            diff = await computeDiff(env, dir, base)
        }
        diffSummary = diff.summary
        checkPause()

        const green = await runGates({
            env,
            finding,
            app,
            dir,
            base,
            diff,
            how,
            agentTouched,
            extraPaths,
            limits,
            verifyText,
            command,
            baseline,
            after,
            before,
            scanAfter: () => scanClone(ctx, detectors, app, dir),
            add,
            lockfile,
        })
        if (!green) {
            const red = proofs
                .filter(
                    (p) =>
                        p.name.startsWith('gate:')
                        && !p.ok
                        && p.level !== 'not-run',
                )
                .map((p) => p.name)
            return await conclude('failed_gate', 'open', {
                reason: red.map(gateWords).join('; '),
            })
        }
        let bugProven = false
        if (bug && bugSeen) {
            const result = await runCheck(env, dir, bug)
            bugProven = result === 'absent'
            add({
                name: 'gate:bug',
                ok: result !== 'seen',
                detail:
                    bugProven ?
                        'the script showed the bug before the change and no longer does'
                    : result === 'seen' ? 'the script still shows the bug'
                    : 'the script that showed the bug did not run to the end',
                durationMs: 0,
                ...(result === 'broken' || result === 'not-run' ?
                    { level: 'not-run' as const }
                :   {}),
            })
            if (result === 'seen')
                return await conclude('failed_gate', 'open', {
                    reason: gateWords('gate:bug'),
                })
        }
        checkPause()

        const workflow = await hasWorkflow(env, dir)
        const watch = Boolean(app.remote) && workflow
        const ownerCheckout =
            !app.remote && !isCopy(env.home, app.path) ?
                await checkedOutAt(env, app.path, app.defaultBranch)
            :   null
        const reasons = decide({
            finding,
            policy,
            modeChosen: true,
            proofStrength: command.strength,
            ...(command.note ? { proofNote: command.note } : {}),
            agentTouched,
            bugProven,
            extraBlockers: [
                ...(mergeBlocked ? [mergeBlocked] : []),
                ...(proofs.some((p) => p.level === 'amber') ?
                    ['a check was flagged amber and needs a human look']
                :   []),
                ...(ownerCheckout !== null ?
                    [
                        `merging would move your checkout of ${app.defaultBranch}: run git -C ${ownerCheckout} merge --ff-only ${branch}, or approve`,
                    ]
                :   []),
            ],
        }).reasons
        const mergeNote =
            reasons.length === 0 ?
                'Eligible to merge alone when the checks of this pull request are green.'
            :   `Waits for the owner: ${reasons.join('; ')}.`
        const body = prBody({
            finding,
            how: agentTouched ? 'agent' : 'recipe',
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
            ...(waitsForOwner(finding) ? ['-m', body] : []),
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

        if (waitsForOwner(finding))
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
                ok: checks.state === 'green' || checks.state === 'none',
                detail:
                    checks.state === 'none' ?
                        'the repository has no workflow'
                    :   checksWords(checks),
                durationMs: 0,
            })
            if (checks.state === 'red' || checks.state === 'timeout')
                return await conclude('proposed', 'proposed', {
                    reason: checksWords(checks),
                    patch: { branch, prUrl },
                })
            checkPause()
            const merged = await mergePullRequest(
                env,
                dir,
                prUrl,
                headSha ?? undefined,
            )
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
        if (error instanceof Parked) {
            const parked = await conclude('parked', 'open', {
                reason: error.message,
            })
            if (intent === 'fix') keepRetry(env, finding.id)
            return parked
        }
        const message = error instanceof Error ? error.message : String(error)
        return await conclude('error', 'open', { error: message })
    }
}

function hasEvent(env: FixEnv, findingId: string, action: string): boolean {
    return (
        env.db
            .query(
                'SELECT 1 FROM events WHERE finding_id = ? AND action = ? LIMIT 1',
            )
            .get(findingId, action) !== null
    )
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
