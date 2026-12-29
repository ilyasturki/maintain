import { whatOf } from '../api/sentences.ts'
import { isNoticed, keepNoticed } from '../core/noticed.ts'
import { keepSays } from '../core/says.ts'
import { scrub } from '../core/scrub.ts'
import { knownFor } from '../core/scan.ts'
import { basename } from 'node:path'
import type { Recipe } from '../core/recipe.ts'
import { isRepoPath } from '../core/inside.ts'
import {
    NIX_HASH_SCRIPT_STEP,
    NIX_HASH_STEP,
} from '../detectors/deps/nix-hash.ts'
import { buildFlake, refreshNixHashes, runHashScript } from './nix-hash.ts'
import type { FixVerdict } from '../agent/schema.ts'
import {
    type Attempt,
    type DiffSummary,
    type Proof,
    insertAttempt,
    listAttempts,
    updateAttempt,
} from '../core/attempts.ts'
import {
    askQuestion,
    forgetStop,
    getChange,
    isStopping,
    patchChange,
    recordState,
    setStep,
    settleStop,
} from '../core/changes.ts'
import type { Db } from '../core/db.ts'
import { ConfigError } from '../core/errors.ts'
import { isRemade, recordEvent } from '../core/events.ts'
import { sendingOf } from '../core/sending.ts'
import {
    type Finding,
    getFinding,
    planAnew,
    setIntent,
    transition,
    waitsForOwner,
} from '../core/finding.ts'
import { engineReady } from '../agent/select.ts'
import { aiStop, parkAi } from '../core/allowance.ts'
import {
    type FixLimits,
    loadConfigs,
    resolveFixLimits,
    resolvePolicy,
} from '../core/policy.ts'
import { isDoubted, withWhys } from '../core/whys.ts'
import { type App, listApps } from '../core/registry.ts'
import type { FindingState, Outcome, Policy, Tier } from '../core/types.ts'
import { commitMessage, prBody } from './body.ts'
import { cleanOf, layClean } from './clean.ts'
import {
    branchFor,
    discardBranch,
    prepareClone,
    targetApp,
    workDir,
} from './clone.ts'
import {
    OPEN_QUESTION,
    UNCLEAR,
    deadlineOf,
    questionOf,
    runAgentStep,
} from './agent-step.ts'
import {
    START_GATE,
    ENDINGS,
    brokenEnding,
    heldFor,
    refusedBefore,
    type Ending,
    agentEnding,
    baselineEnding,
    endingOf,
} from './endings.ts'
import { LOCKFILES } from './reinstall.ts'
import { installDependencies } from './install.ts'
import { type Opening, openingOf, pageOf } from './look.ts'
import {
    forgetWork,
    keepWorkAsks,
    rescueWork,
    restoreWork,
    saveWork,
    workAsks,
} from './work.ts'
import { isPaused, nextStep, tierDefaults, usesAi } from './eligibility.ts'
import { waitsToRetry } from '../core/online.ts'
import { CI_ENV, FixError, type FixEnv } from './env.ts'
import { cloneCtx, sandboxActive, sandboxRefusal } from './sandbox.ts'
import { discard } from '../core/discard.ts'
import {
    ALREADY_RED,
    BESIDE,
    BIG_JUMP,
    isNotAsShown,
    notAsShown,
    isBigJump,
    DOUBTED,
    refusedOnce,
    STILL_RED,
    decide,
    isStillRed,
} from './verdict.ts'
import { asksBy, asksFor } from './always-asks.ts'
import {
    REDO,
    type Stuck,
    settleStuck,
    stuckChecks,
    stuckDelivery,
    stuckMerge,
} from './stuck.ts'
import { movedWords } from '../detectors/deps/outdated.ts'
import { titles } from '../detectors/titles.ts'
import { closedNames, vulnerableNames } from '../detectors/security/vuln.ts'
import { detectorsFor } from '../jobs/detector.ts'
import { gateWords, runGates } from './verify.ts'
import {
    type Diff,
    type ScanResult,
    computeDiff,
    pathPolicyFor,
    scanClone,
} from './gates.ts'
import { ownScripts } from '../jobs/load.ts'
import { dropYes, hasYes, yesOf } from '../core/yes.ts'
import { prepareFlake } from './flake.ts'
import {
    addAuthored,
    addMade,
    amendTree,
    commitTree,
    fileAt,
    layStill,
    layTree,
    isAuthored,
    leftOut,
    observeMade,
    putFile,
    stamps,
    takeTree,
} from './folder.ts'
import { gitOut, stillOf } from './git.ts'
import { acquireLock } from './lock.ts'
import {
    type ProofCommand,
    type ProofRun,
    buildCommand,
    detectProof,
    missingIn,
    proofFocus,
    displayCommand,
    runProof,
    tail,
} from './proof.ts'
import { runCheck } from '../review/check.ts'
import type { Check } from '../review/types.ts'
import {
    defaultBranchCiRed,
    deleteRemoteBranch,
    hasWorkflow,
    onGithub,
    openPullRequest,
    checksWords,
    pullRequestChecks,
    pushBranch,
} from './publish.ts'
import { type Place, deliver, recordDelivery } from './deliver.ts'
import { keepPictures } from './pictures.ts'
import { noteTried } from '../core/tried.ts'
import { doubtIn } from './sight.ts'
import { NETWORK, START_DETECTOR } from './starts.ts'
import { checksFail, checksPass } from './checks.ts'
import {
    CHECKS_DETECTOR,
    checksId,
    failsBefore,
    noteOwnChecks,
} from '../core/checks.ts'
import { runMergePr } from './merge-pr.ts'
import {
    type Held,
    KEPT,
    Unjudged,
    heldOf,
    isKept,
    isUpdate,
    itemsOf,
    keptWords,
    leaveOut,
    needsReading,
    readChange,
    stoppedByRules,
    keepRefusal,
    refusedBy,
} from './judge.ts'
import { without } from './narrow.ts'
import { type Sent, mergeKept, sentBefore, startSending } from './sent.ts'
import { beyondYes, planWithin, rememberShown, unshown } from './standing.ts'
import {
    type Broken,
    RULE_GATE,
    movedBy,
    movedPackages,
    ruleProof,
} from './rules.ts'
import { type LockfileCheck, refreshAfterAgent } from './reinstall.ts'
import { tryRepairs } from './repairs.ts'
import { loadGlobalSettings } from '../daemon/global.ts'
import { buildLimits } from '../review/build.ts'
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

type Problem = {
    reason: string
    ending: Ending
    output: string
    broken: boolean
    // Made again at once, without what a rule keeps.
    without?: boolean
}

const stopped = (reason: string, output: string): Problem => ({
    reason,
    ending: ENDINGS.recipe,
    output: `The update was not made, ${reason}:\n${output}`,
    broken: true,
})

const isOpen = (proof: Proof): boolean => proof.name === START_GATE && proof.ok

export { AGENT_MODEL } from './agent-step.ts'

const CI_RED = 'the default branch CI is red'
const MAX_RETURNS = 3
const LAST_CENTS = 0.02
const MENDABLE = new Set([
    'gate:install',
    'gate:lockfile',
    'gate:proof',
    'gate:start',
    'gate:bug',
    'gate:detector-clean',
    'gate:no-new-findings',
])

const isRefused = (db: Db, id: string): boolean =>
    getFinding(db, id)?.state === 'dismissed'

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

// What it waits for now may last: the page says so, and asks again once it is ready.
function loseYes(env: FixEnv, id: string): void {
    if (!hasYes(env.db, id)) return
    dropYes(env.db, id)
    recordState(env.db, id, env.ctx.now())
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

async function settingsOf({ ctx, configDir }: FixEnv, app: App) {
    return {
        ...(await resolvePolicy(ctx, app, configDir, tierDefaults)),
        review: (await loadGlobalSettings(ctx, configDir)).review,
        resolved: await resolveFixLimits(ctx, app, configDir),
    }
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
    const app = targetApp(
        withWhys(env.db, appById(env, finding.appId), finding.id),
        finding,
    )
    const { policy, tier, review, resolved } = await settingsOf(env, app).catch(
        (error: unknown) => {
            if (error instanceof ConfigError && hasYes(db, findingId)) {
                patchChange(db, findingId, ENDINGS.settings)
                loseYes(env, findingId)
            }
            throw error
        },
    )
    const limits =
        finding.fix === 'feature' ? buildLimits(resolved, review) : resolved
    const asksAi = usesAi(finding) || needsReading(db, app, finding)
    const signedIn = !asksAi || (await engineReady(env))
    const next = nextStep(db, ctx.now(), app, finding, policy, limits, {
        force: options.force,
        review,
        promisedUsd: promised.get(db),
        signedIn,
    })
    if (next.will !== 'run') {
        loseYes(env, findingId)
        return skipped(next.reason)
    }
    const held = asksAi ? next.budgetUsd : 0
    promise(db, held)
    try {
        return await startAttempt(
            env,
            finding,
            app,
            policy,
            tier,
            limits,
            next.budgetUsd,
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
    const refusal = await sandboxRefusal(env)
    if (refusal) {
        if (!hasEvent(env, finding.id, 'needs_sandbox'))
            note(env, finding, 'needs_sandbox', { reason: refusal })
        loseYes(env, finding.id)
        return skipped(refusal)
    }
    const lock = acquireLock(`${env.home}/work/${app.id}.lock`, ctx.now())
    if (!lock) return skipped('another attempt is running on this app')
    try {
        const fresh = getFinding(db, finding.id)
        if (fresh?.state !== finding.state || fresh.intent !== finding.intent)
            return skipped('it changed while it waited its turn')
        const sent = await sentBefore(env, finding, app)
        if (sent) return await recordSent(env, finding, app, sent)
        forgetStop(db, finding.id)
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
        settleStop(db, finding.id, ctx.now())
        lock.release()
    }
}

async function recordSent(
    env: FixEnv,
    initial: Finding,
    app: App,
    { sha, place, prUrl, alone, watch }: Sent,
): Promise<AttemptResult> {
    const { db, ctx } = env
    const finding = moveToFixing(env, initial)
    const { n } = listAttempts(db, finding.id).at(-1) as Attempt
    updateAttempt(db, finding.id, n, {
        outcome: 'merged',
        error: null,
        headSha: sha,
        prUrl,
    })
    if (finding.fix !== 'merge-pr')
        await recordDelivery(env, app, finding.id, place, sha)
    transition(db, finding.id, 'merged', {
        actor: alone ? 'runner' : 'user',
        now: ctx.now(),
        action: 'merged',
        detail: { attempt: n, sha, ...(alone ? {} : { approved: true }) },
        patch: {
            attempts: finding.attempts + 1,
            prUrl,
            mergedSha: sha,
            mergedAt: ctx.now().toISOString(),
            mergedAlone: alone,
            watch: watch ? 'open' : 'none',
        },
    })
    recordState(db, finding.id, ctx.now())
    return { findingId: finding.id, status: 'merged', reason: null, attempt: n }
}

const NIX_STEPS = new Set([NIX_HASH_STEP, NIX_HASH_SCRIPT_STEP])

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
    const ordered = intent === 'fix' || isRefused(db, checksId(app.id))
    let yes = how === 'recipe' && ordered ? yesOf(db, initial.id) : null
    if (!yes) dropYes(db, initial.id)
    const finding = moveToFixing(env, initial)
    const enter = (name: Parameters<typeof setStep>[2]): void =>
        setStep(db, finding, name, ctx.now())
    enter('understanding')
    patchChange(db, finding.id, { failure: null, failureNext: null })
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
    let branch = branchFor(finding.kind, finding.id)
    const proofs: Proof[] = []
    let cost = 0
    let session: string | null = null
    let diffSummary: DiffSummary | null = null
    let dir = ''
    let base = ''
    let headSha: string | null = null
    let prepared = false
    let agentTouched = false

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
        if (yes && !hasYes(db, finding.id))
            throw new Parked('the yes was taken back')
        const paused = yes ? null : isPaused(db, app.id)
        if (paused) throw new Parked(paused)
        if (isStopping(db, finding.id)) throw new Parked('you stopped it')
    }

    const prove = async (
        ...args: Parameters<typeof runProof>
    ): Promise<ProofRun> => {
        const run = await runProof(...args)
        if (env.signal?.aborted) checkPause()
        return run
    }

    // What of this attempt may be online beside the app, for a stop to take down.
    let pushed = false
    let prUrl: string | null = null
    let asks: string | null = null
    let madeAsks: string | null = null
    let readAsks: string | null = null
    let onlineRed = false
    let doubt: string | null = null
    let strength: string | null = null
    const conclude = async (
        outcome: Outcome,
        to: FindingState,
        detail: {
            reason?: string
            error?: string
            ending?: Ending
            approved?: boolean
            patch?: Parameters<typeof transition>[3]['patch']
        } = {},
    ): Promise<AttemptResult> => {
        const goesOn = outcome === 'question' || outcome === 'parked'
        if (outcome !== 'parked') dropYes(db, finding.id)
        if (goesOn && how === 'agent') {
            if (agentTouched)
                await saveWork(env, dir, base, finding.id).catch(
                    (error: Error) =>
                        ctx.log('warn', `the work was lost: ${error.message}`),
                )
        } else forgetWork(env, finding.id)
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
            actor: detail.approved ? 'user' : 'runner',
            now: ctx.now(),
            action:
                outcome === 'merged' || outcome === 'proposed' ?
                    outcome
                :   `fix_${outcome}`,
            detail: {
                attempt: n,
                ...(detail.reason ? { reason: detail.reason } : {}),
                ...(detail.approved ?
                    { approved: true, sha: detail.patch?.mergedSha ?? null }
                :   {}),
            },
            patch: { attempts, ...detail.patch },
        })
        if (['failed_gate', 'agent_failed', 'error'].includes(outcome))
            patchChange(db, finding.id, detail.ending ?? ENDINGS.stuck)
        if (outcome !== 'question') recordState(db, finding.id, ctx.now())
        if (
            outcome === 'proposed'
            && (policy.freedom === 'everything'
                || (policy.freedom === 'small'
                    && finding.fix !== 'feature'
                    && !isBigJump(finding)))
        )
            patchChange(
                db,
                finding.id,
                heldBack(
                    finding,
                    onlineRed || isStillRed(proofs),
                    asks,
                    agentTouched && !policy.agentAutoMerge,
                    isDoubted(db, finding.id),
                    refusedBy(db, app, finding.id),
                    doubt !== null,
                    proofs,
                    strength,
                ),
            )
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

    // Nothing is left to do, so it leaves the line without being shown as done.
    const over = async (reason: string): Promise<AttemptResult> => {
        const ended = await conclude('parked', 'open', { reason })
        transition(db, finding.id, 'resolved', {
            actor: 'runner',
            now: ctx.now(),
            action: 'already_gone',
            detail: { reason },
        })
        return { ...ended, status: 'skipped' }
    }

    // As a change that was ready and is online already ends.
    const alreadyOnline = async (
        reason: string,
        { failure: why }: Ending = ENDINGS.already,
    ): Promise<AttemptResult> => {
        const ended = await over(reason)
        patchChange(db, finding.id, { why })
        recordState(db, finding.id, ctx.now())
        return ended
    }

    try {
        checkPause()
        await rescueWork(env, workDir(env, app)).catch((error: Error) =>
            ctx.log('warn', `interrupted work was lost: ${error.message}`),
        )
        const prep = await prepareClone(env, app, branch)
        dir = prep.dir
        base = prep.base
        prepared = true
        const still = stillOf(dir)
        let tree = base
        note(env, finding, 'clone_ready', { attempt: n, branch, base })

        const sandbox = await sandboxActive(env)
        const recipeNetwork =
            how === 'recipe' && finding.recipe?.network === true
        const proofCtx = cloneCtx(env, {
            network: recipeNetwork,
            sandbox,
            copyOf: dir,
        })
        const installCtx = cloneCtx(env, { network: true, sandbox })
        await prepareFlake(env, app, dir, sandbox)
        const command: ProofCommand = await detectProof(
            ctx,
            still,
            repo.verify,
            app.stacks,
            proofFocus(finding),
        )
        const verifyText = displayCommand(command.argv)
        const timeout = limits.proofTimeoutMinutes * 60_000

        const install = await installDependencies(
            installCtx,
            dir,
            timeout,
            app.stacks,
            still,
        )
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
            if (baseline.ok)
                noteOwnChecks(db, app.id, command.strength === 'strong')
            if (baseline.ok && command.strength === 'strong')
                noteTried(db, app.id, 'checks', true, ctx.now())
            const isRepair = finding.detector === CHECKS_DETECTOR
            if (baseline.ok) {
                if (isRepair)
                    return await over('the checks pass without a change')
                checksPass(db, app.id, ctx.now())
            } else if (!failsBefore(finding.detector) || isRepair) {
                const ending = baselineEnding(baseline, install)
                const own = isRepair || finding.fix === 'feature' || ordered
                const missing = install?.missing ?? missingIn(baseline.output)
                if (
                    own ?
                        missing || (install?.ok === false && !isRepair)
                    :   install?.ok === false && NETWORK.test(install.output)
                )
                    return await conclude(
                        own ? 'failed_gate' : 'error',
                        own ? 'needs_you' : 'open',
                        {
                            reason: 'the app is already failing its own checks',
                            ending,
                        },
                    )
                if (!own) {
                    const waiting = await conclude('parked', 'open', {
                        reason: 'the app is already failing its own checks',
                    })
                    checksFail(db, app.id, ctx.now(), {
                        command: verifyText,
                        output:
                            install?.ok === false ?
                                install.output
                            :   baseline.output,
                        ending: missing ? ending : null,
                    })
                    return { ...waiting, status: 'skipped' }
                }
            }
        }
        let mergeBlocked: string | null = null
        const github = await onGithub(env, app)
        if (github) {
            const ci = await defaultBranchCiRed(env, app)
            if (!ci.known) mergeBlocked = ci.detail
            else if (
                ci.red
                && !finding.detector.startsWith('ci/')
                && finding.detector !== CHECKS_DETECTOR
            )
                mergeBlocked = CI_RED
            add({
                name: 'baseline:ci',
                ok: true,
                detail: ci.detail,
                durationMs: 0,
            })
        }
        const settle = (): Promise<void> =>
            layTree(env, dir, tree, 'keep-ignored')
        const opening: Opening | null =
            sandbox ?
                await openingOf(
                    env,
                    app,
                    dir,
                    base,
                    finding.detector === START_DETECTOR,
                )
            :   null
        checkPause()
        if (opening?.opens)
            add({
                name: 'baseline:start',
                ok: true,
                detail: 'the app starts and its first page answers',
                durationMs: 0,
            })
        const bug =
            finding.watcher === 'review' ?
                (finding.evidence as { check?: Check } | null)?.check
            :   undefined
        const bugNow = bug && (await runCheck(env, dir, bug))
        const bugSeen = bugNow === 'seen'
        if (bugNow === 'absent') return await over('the bug is already gone')
        let bugProven = false
        const proves = command.strength !== 'none'
        // Read from the still copy, so a change that brings its own build is seen.
        const buildStep = async (): Promise<ProofCommand | null> => {
            const found = await buildCommand(ctx, still, app.stacks)
            return found?.argv.join() === command.argv.join() ? null : found
        }
        const baseBuild = how === 'agent' ? await buildStep() : null
        if (baseBuild) await prove(proofCtx, baseBuild, dir, timeout)
        await observeMade(env, dir, base)
        await settle()
        const detectors = await detectorsFor(env, finding)
        const before: ScanResult = await scanClone(
            ctx,
            detectors,
            app,
            still,
            knownFor(db, app),
        )
        checkPause()
        // Planned on what was online then: another change may have moved the same building blocks since.
        if (
            /^(?:deps|security)\//.test(finding.detector)
            && !before.errors.has(finding.detector)
        ) {
            const now = before.findings.get(finding.id)
            const left =
                yes && (await planWithin(env, dir, base, finding, yes, now))
            if (left === 'online')
                return await alreadyOnline('all of it is online already')
            if (left === 'partly')
                return await alreadyOnline(
                    'part of it is online already, the rest is not asked for',
                    ENDINGS.partlyAlready,
                )
            if (left === 'gone') return await over('nothing is left to update')
            if (left) planAnew(db, finding, left)
            else if (now && (now.recipe || !finding.recipe))
                planAnew(db, finding, now)
            else if (
                !now
                && detectors.some(({ id }) => id === finding.detector)
                && ['outdated', 'vuln'].includes(finding.kind)
            )
                return await over('nothing is left to update')
        }

        const extraPaths: string[] = []
        let summary: string | null = null
        let reworded = false
        const dossierText =
            finding.fix === 'feature' ?
                (
                    await buildDossier(ctx, db, {
                        appId: app.id,
                        dir: still,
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
                base,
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
        let keeps: Held[] = []
        const judging = async <T>(
            ask: () => Promise<T & { costUsd: number }>,
        ): Promise<T> => {
            try {
                const judged = await ask()
                cost += judged.costUsd
                return judged
            } catch (error) {
                if (!(error instanceof Unjudged)) throw error
                checkPause()
                if (error.away) {
                    yes = null
                    dropYes(db, finding.id)
                    throw new Parked(
                        `the owner's rules wait to be read: ${error.message}`,
                        error.until,
                    )
                }
                throw new FixError(
                    `the owner's rules could not be read: ${error.message}`,
                    ENDINGS.rulesUnjudged,
                )
            }
        }
        let continued = false
        let page = '/'
        let deadline = 0
        const agentRound = async (
            failure?: string,
        ): Promise<AttemptResult | null> => {
            const refused = await previousReason(env, finding.id)
            const failing =
                baseline && !baseline.ok ?
                    `the checks already fail before any change, and ${
                        failsBefore(finding.detector) ?
                            'must pass after yours'
                        :   'your change must not make them any worse, repairing them is not your work'
                    }:\n${tail(baseline.output, 40)}`
                :   null
            if (!agentTouched) {
                agentTouched = true
                yes = null
                dropYes(db, finding.id)
                checkPause()
                deadline = deadlineOf(env, finding)
            }
            enter('changing')
            const { result, costUsd, calls } = await runAgentStep(env, {
                app,
                finding,
                dir,
                shell: sandbox,
                paths: pathPolicyFor(finding, 'agent', extraPaths).allowed,
                check: verifyText,
                failure,
                previous:
                    [refused, failing].filter(Boolean).join('\n\n')
                    || undefined,
                continued,
                dossier: dossierText,
                budgetUsd: budgetUsd - cost,
                deadline,
            })
            continued = true
            cost += costUsd
            session = result.sessionId ?? session
            note(
                env,
                finding,
                'agent_finished',
                {
                    attempt: n,
                    ok: result.ok,
                    limited: result.limited,
                    costUsd,
                    calls: calls.length,
                    status: result.structured?.status ?? null,
                },
                'agent',
            )
            if (result.limited) {
                const until = parkAi(db, result.limitResetAt, ctx.now())
                throw new Parked(
                    `the agent hit its usage limit until ${until}`,
                    until,
                )
            }
            checkPause()
            // Signed out in the middle of the work: that is no try.
            if (
                !result.ok
                && (result.done.failure === 'signed-out'
                    || !(await engineReady(env, true)))
            )
                throw new Parked('the AI is not signed in')
            if (!result.ok) {
                add({
                    name: 'agent',
                    ok: false,
                    detail: result.error ?? 'the agent failed',
                    durationMs: 0,
                })
                const ending = agentEnding(result.error)
                return await conclude(
                    'agent_failed',
                    ending === ENDINGS.ai ? 'open' : 'gave_up',
                    { reason: result.error ?? 'the agent failed', ending },
                )
            }
            const verdict = result.structured as FixVerdict
            summary = verdict.summary
            page = pageOf(verdict.page)
            if (verdict.status === 'fixed' || verdict.touches)
                madeAsks ??= asksBy(verdict.touches)
            if (madeAsks) keepWorkAsks(env, finding.id, madeAsks)
            keepSays(db, finding.id, n, verdict.says)
            keepNoticed(
                db,
                finding,
                whatOf(finding, getChange(db, finding.id)),
                (verdict.noticed ?? []).map(scrub),
                ctx.now(),
            )
            if (verdict.planted?.trim())
                add({
                    name: 'planted',
                    ok: true,
                    level: 'not-run',
                    detail: verdict.planted.trim(),
                    durationMs: 0,
                })
            add({
                name: 'agent',
                ok: verdict.status === 'fixed',
                detail: `${verdict.status}: ${verdict.summary} (${calls.length} calls, ${costUsd.toFixed(2)} $)`,
                durationMs: 0,
            })
            if (verdict.status === 'needs_human') {
                const question = questionOf(verdict)
                if (!question && !reworded) {
                    reworded = true
                    return await agentRound(UNCLEAR)
                }
                const asked = await conclude('question', 'needs_you', {
                    reason: `the agent asks: ${verdict.summary}`,
                })
                const { text, answers } = question ?? OPEN_QUESTION
                askQuestion(db, finding.id, text, answers, ctx.now())
                return asked
            }
            if (verdict.status !== 'fixed')
                return await conclude('agent_failed', 'gave_up', {
                    reason: `the agent says ${verdict.status}: ${verdict.summary}`,
                    ending: ENDINGS.impossible,
                })
            await refreshManifests()
            return null
        }

        const recipeRound = async (): Promise<
            AttemptResult | Problem | null
        > => {
            enter('changing')
            const skipped: string[] = []
            keeps = heldOf(db, app, finding)
            const listed = itemsOf(finding).map(({ name }) => name)
            const kept = [...new Set(keeps.map(({ name }) => name))]
            const narrow = (recipe: Recipe): Recipe | null =>
                kept.length > 0 ? without(recipe, listed, kept) : recipe
            for (const rule of new Set(keeps.map((held) => held.rule)))
                add({
                    name: KEPT,
                    ok: true,
                    level: 'not-run',
                    detail: keptWords(
                        keeps
                            .filter((held) => held.rule === rule)
                            .map(({ name }) => name),
                        rule,
                    ),
                    durationMs: 0,
                })
            if (isKept(db, app, finding)) {
                dropYes(db, finding.id)
                return await conclude('parked', 'open', {
                    reason: `a rule of the owner keeps ${kept.join(', ')} as it is`,
                })
            }
            for (const { path, content } of finding.recipe?.writes ?? []) {
                if (!isRepoPath(path))
                    throw new FixError(
                        `the recipe writes outside the repo: ${path}`,
                    )
                await putFile(env, dir, path, content)
                addAuthored(dir, [path])
            }
            const recipeCtx = cloneCtx(env, {
                network: finding.recipe?.network === true,
                sandbox,
                files:
                    finding.watcher === 'jobs' ?
                        ownScripts(
                            env.configDir,
                            (finding.recipe?.commands ?? []).flat(),
                        )
                    :   [],
            })
            const apply = async (commands: string[][], optional = false) => {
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
                        let current = await takeTree(env, dir, base)
                        const step = await refreshNixHashes(
                            {
                                read: (file) => fileAt(env, dir, current, file),
                                async write(file, text) {
                                    current = await amendTree(
                                        env,
                                        dir,
                                        current,
                                        { [file]: text },
                                    )
                                    await putFile(env, dir, file, text)
                                },
                                build: () =>
                                    buildFlake(installCtx, dir, timeout),
                            },
                            argv.slice(1),
                        )
                        checkPause()
                        add({
                            name: 'apply',
                            ok: step.ok,
                            detail: step.detail,
                            durationMs: 0,
                        })
                        if (step.ok) continue
                        return stopped(
                            'the nix hash could not be refreshed',
                            step.detail,
                        )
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
                        const detail = `${argv.join(' ')} failed:\n${tail(`${run.stdout}\n${run.stderr}`, 12)}`
                        add({
                            name: 'apply',
                            ok: false,
                            detail,
                            durationMs: 0,
                        })
                        if (optional) {
                            skipped.push(detail)
                            return 'skipped' as const
                        }
                        return stopped(
                            `the recipe command ${argv[0]} failed`,
                            detail,
                        )
                    }
                }
                return null
            }
            // One package that cannot be updated never holds back the others.
            const update = async (recipe: Recipe) => {
                if (!recipe.each) return await apply(recipe.commands)
                const steps = recipe.commands.filter((argv) =>
                    NIX_STEPS.has(argv[0] as string),
                )
                const all = recipe.commands.filter(
                    (argv) => !NIX_STEPS.has(argv[0] as string),
                )
                const together = await apply(all, true)
                if (together === 'skipped') {
                    let done = 0
                    for (const commands of recipe.each) {
                        const one = await apply(
                            commands.filter(
                                (argv) => !NIX_STEPS.has(argv[0] as string),
                            ),
                            true,
                        )
                        if (one === null) done++
                        else if (one !== 'skipped') return one
                    }
                    if (done === 0)
                        return stopped(
                            'no package could be updated',
                            skipped.join('\n\n'),
                        )
                    if (
                        finding.detector.startsWith('deps/outdated')
                        && done < recipe.each.length
                    )
                        patchChange(db, finding.id, {
                            what: titles.updates(done),
                        })
                } else if (together) return together
                return await apply(steps)
            }
            const recipe = narrow(finding.recipe as Recipe)
            if (!recipe) return againstRules([movedBy(keeps[0]!.rule, kept)])
            const failed = await update(recipe)
            if (failed && failed !== 'skipped') return failed
            let ran = finding.recipe?.commands.length ?? 0
            if (finding.detector === 'security/vuln') {
                const detector = detectors.find(
                    (d) => d.id === finding.detector,
                )
                const remaining = async () => {
                    const path = await layStill(
                        env,
                        dir,
                        await takeTree(env, dir, base),
                    )
                    return (
                        await detector
                            ?.run({ ...app, path }, ctx)
                            .catch(() => [])
                    )?.find(
                        (raw) =>
                            raw.kind === finding.kind
                            && raw.subject === finding.subject,
                    )
                }
                const left = await remaining()
                if (left) {
                    const names = vulnerableNames(left)
                    const open = itemsOf(left).map(({ name }) => name)
                    // A package that became vulnerable since is not part of the yes.
                    const held = [...kept, ...(yes ? unshown(yes, open) : [])]
                    const newer =
                        left.recipe && held.length > 0 ?
                            without(left.recipe, open, held)
                        :   left.recipe
                    if (newer) {
                        add({
                            name: 'retarget',
                            ok: true,
                            detail: `${names} still has known problems after the update: trying the newer fixed versions`,
                            durationMs: 0,
                        })
                        const again = await update(newer)
                        if (again && again !== 'skipped') return again
                        ran += newer.commands.length
                    }
                    const last = newer ? await remaining() : left
                    const closed =
                        last && closedNames(finding.evidence, last.evidence)
                    if (closed?.length)
                        patchChange(db, finding.id, {
                            what: titles.vulnerable(closed),
                        })
                    if (closed?.length === 0) {
                        add({
                            name: 'apply',
                            ok: false,
                            detail: `no clean version of ${names}`,
                            durationMs: 0,
                        })
                        return await conclude('failed_gate', 'gave_up', {
                            reason: `no clean version of ${names} within this major`,
                            ending: ENDINGS.noVersion,
                        })
                    }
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
            return null
        }

        const stage = async (): Promise<Diff> => {
            tree = await takeTree(env, dir, base)
            return computeDiff(env, dir, base, tree)
        }
        const nothing = (reason: string, ending: Ending): Problem => {
            add({ name: 'apply', ok: false, detail: reason, durationMs: 0 })
            return { reason, ending, output: reason, broken: false }
        }
        let judged = dir
        const bugIsGone = async (): Promise<boolean> => {
            if (!bug || !bugSeen) return true
            const result = await runCheck(env, judged, bug)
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
            return result !== 'seen'
        }
        const againstRules = (broken: readonly Broken[]): Problem => {
            const [first] = broken as [Broken]
            for (const one of broken) add(ruleProof(one))
            const canLeaveOut =
                !agentTouched
                && isUpdate(finding)
                && leaveOut(db, app, finding, broken, proofs)
            if (!canLeaveOut) keepRefusal(env, finding, first.rule)
            return {
                reason: gateWords(RULE_GATE),
                ending: brokenEnding(first),
                output: broken.map((one) => ruleProof(one).detail).join('\n'),
                broken: false,
                without: canLeaveOut,
            }
        }
        const checkRound = async (): Promise<Problem | Diff> => {
            let diff: Diff
            try {
                diff = await stage()
            } catch (error) {
                return nothing((error as Error).message, ENDINGS.stuck)
            }
            if (diff.changes.length === 0)
                return nothing('the fix changed nothing', ENDINGS.nothing)
            enter('checking')
            let after: ProofRun | null = null
            judged = dir
            // Everything below judges a clean copy of the commit, never the folder the work was done in.
            let uninstalled: Proof | null = null
            const clean = async (): Promise<boolean> => {
                const copy = await layClean(env, app, dir, tree, timeout)
                judged = copy.at
                checkPause()
                if (copy.install?.ok !== false || install?.ok === false)
                    return true
                uninstalled = {
                    name: 'gate:install',
                    ok: false,
                    detail: `installing dependencies failed:\n${tail(copy.install.output, 12)}`,
                    durationMs: copy.install.durationMs,
                }
                return false
            }
            if (proves || opening || bugSeen || (await buildStep()))
                for (let again = false; ; again = true) {
                    if (!(await clean())) break
                    // A build the change brings shows what it writes by writing it again.
                    const mine =
                        again ?
                            []
                        :   diff.changes
                                .filter(
                                    ({ status, path }) =>
                                        status === 'A'
                                        && !isAuthored(dir, path)
                                        && !LOCKFILES.includes(basename(path)),
                                )
                                .map((change) => change.path)
                    let found = await stamps(env, dir, judged, mine)
                    // The baseline's start saw what its build wrote, so this copy needs it too.
                    const built =
                        mine.length > 0 || (opening && how === 'agent')
                    const build = built ? await buildStep() : null
                    if (build) await prove(proofCtx, build, judged, timeout)
                    if (proves) {
                        after = await prove(proofCtx, command, judged, timeout)
                        for (
                            let repairs = 0;
                            repairs < 3 && !after.ok && !after.timedOut;
                            repairs++
                        ) {
                            const repair = await tryRepairs(
                                env,
                                after.output,
                                dir,
                                tree,
                            )
                            if (!repair) break
                            extraPaths.push(...repair.files)
                            add({
                                name: `repair:${repair.rule}`,
                                ok: true,
                                detail: repair.detail,
                                durationMs: 0,
                            })
                            tree = repair.tree
                            if (!(await clean())) break
                            found = await stamps(env, dir, judged, mine)
                            after = await prove(
                                proofCtx,
                                command,
                                judged,
                                timeout,
                            )
                        }
                        diff = await computeDiff(env, dir, base, tree)
                    }
                    if (uninstalled) break
                    const now = await stamps(env, dir, judged, mine)
                    const rewritten = mine.filter((_, i) => found[i] !== now[i])
                    if (rewritten.length === 0) break
                    addMade(dir, rewritten)
                    diff = await stage()
                }
            const left = await leftOut(env, dir, tree)
            if (left.length > 0)
                add({
                    name: 'left-out',
                    ok: true,
                    level: 'not-run',
                    detail: left.toSorted().slice(0, 40).join(', '),
                    durationMs: 0,
                })
            diffSummary = diff.summary
            checkPause()
            await layStill(env, dir, tree)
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
                scanAfter: () => scanClone(ctx, detectors, app, still),
                add,
                lockfile,
                install: uninstalled,
                ...(opening ?
                    {
                        opens: async () => {
                            await layTree(
                                env,
                                dir,
                                tree,
                                'keep-ignored',
                                judged,
                            )
                            return await opening.check(page, judged)
                        },
                    }
                :   {}),
            })
            checkPause()
            if (green && (await bugIsGone())) {
                const { broken, asks, proof } = await judging(() =>
                    readChange(env, app, finding, dir, base, diff),
                )
                readAsks = asks
                if (proof) add(proof)
                return broken.length > 0 ? againstRules(broken) : diff
            }
            const red = proofs.filter(
                (p) =>
                    p.name.startsWith('gate:')
                    && !p.ok
                    && p.level !== 'not-run',
            )
            const failed = after && !after.ok ? after : null
            return {
                reason: red.map((p) => gateWords(p.name)).join('; '),
                ending: endingOf(red),
                output: [
                    ...red.map((p) => `${gateWords(p.name)}: ${p.detail}`),
                    ...(failed ? [tail(failed.output, 60)] : []),
                ].join('\n\n'),
                broken:
                    red.length > 0
                    && !after?.timedOut
                    && red.every(({ name }) => MENDABLE.has(name)),
            }
        }
        const mayReturn = (problem: Problem): boolean =>
            (agentTouched || problem.broken)
            && budgetUsd - cost > LAST_CENTS
            && (!agentTouched || deadline - ctx.now().getTime() > 60_000)

        if (how === 'agent')
            continued =
                (await restoreWork(env, dir, base, finding.id))
                || getChange(db, finding.id).resume !== null
        if (continued) madeAsks = workAsks(env, finding.id)

        const forgetProofs = (also?: string): void => {
            proofs.splice(
                0,
                proofs.length,
                ...proofs.filter(
                    (p) =>
                        p.ok
                        && p.name !== also
                        && !/^(gate:|start:|left-out$|reinstall$|agent$)/.test(
                            p.name,
                        ),
                ),
            )
        }
        let diff: Diff
        let failure: string | undefined
        let first: Ending | null = null
        for (let returns = 0; ; returns++) {
            const made =
                how === 'recipe' && returns === 0 ?
                    await recipeRound()
                :   await agentRound(failure)
            if (made && !('broken' in made)) return made
            checkPause()
            const checked = made ?? (await checkRound())
            if (!('reason' in checked)) {
                diff = checked
                break
            }
            if (checked.without) {
                tree = base
                await settle()
                forgetProofs(KEPT)
                returns = -1
                continue
            }
            const ending =
                checked.ending === ENDINGS.nothing ?
                    (first ?? checked.ending)
                :   checked.ending
            first ??= checked.ending
            const aiAway =
                parkedUntil(env) !== null || !(await engineReady(env))
            if (returns >= MAX_RETURNS || aiAway || !mayReturn(checked))
                return await conclude(
                    'failed_gate',
                    !agentTouched && aiAway && checked.broken ?
                        'open'
                    :   'gave_up',
                    { reason: checked.reason, ending },
                )
            failure = checked.output
            await settle()
            forgetProofs()
            add({
                name: 'try-again',
                ok: true,
                detail: `sent back to the agent: ${checked.reason}`,
                durationMs: 0,
            })
        }
        let told = finding
        if (finding.kind === 'outdated') {
            const moved = await movedPackages(env, dir, base, diff)
            const words = movedWords(
                finding.evidence,
                new Set(moved.map(({ name }) => name)),
            )
            if (words) {
                patchChange(db, finding.id, words)
                told = { ...finding, title: words.what, detail: words.why }
            } else if (moved.length > 0)
                patchChange(db, finding.id, { what: null })
        }
        const proofStrength =
            command.strength !== 'strong' && proofs.some(isOpen) ?
                'started'
            :   command.strength
        strength = proofStrength
        checkPause()

        const workflow = await hasWorkflow(env, dir, tree)
        const watch = github && workflow
        onlineRed = mergeBlocked !== null
        doubt = doubtIn(proofs, command.strength !== 'strong')
        asks = asksFor(finding, diff) ?? madeAsks ?? readAsks
        const refused = refusedBy(db, app, finding.id)
        const past =
            yes
            && (await beyondYes(env, dir, base, diff, finding, yes, {
                proofs,
                strength,
                blocked: mergeBlocked !== null,
            }))
        const beyond = past?.cause
        const isCovered = yes !== null && !past
        const unsaid = decide({
            finding,
            policy,
            modeChosen: true,
            proofStrength,
            ...(command.note ? { proofNote: command.note } : {}),
            agentTouched,
            bugProven,
            extraBlockers: [
                ...(mergeBlocked ? [mergeBlocked] : []),
                ...(isDoubted(db, finding.id) ? [DOUBTED] : []),
                ...(refused === null ? [] : [refusedOnce(refused)]),
                ...(doubt === null ? [] : [doubt]),
                ...(asks === null ? [] : [asks]),
                ...(proofs.some((p) => p.level === 'amber') ?
                    ['a check was flagged amber and needs a human look']
                :   []),
            ],
        }).reasons
        const reasons = isCovered ? [] : unsaid
        if (past && reasons.length === 0) {
            yes = null
            dropYes(db, finding.id)
            checkPause()
        }
        const mergeNote =
            isCovered ?
                'Made again under the yes of the owner: it goes online when the checks of this pull request are green.'
            : reasons.length === 0 ?
                'Eligible to merge alone when the checks of this pull request are green.'
            :   `Waits for the owner: ${reasons.join('; ')}.`
        const body = prBody({
            finding: told,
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
        headSha = await commitTree(env, dir, {
            tree,
            parents: [base],
            message: `${[
                commitMessage(told),
                ...(waitsForOwner(finding) ? [body.trim()] : []),
            ].join('\n\n')}\n`,
        })
        await gitOut(env, dir, ['update-ref', `refs/heads/${branch}`, headSha])
        note(env, finding, 'committed', { attempt: n, sha: headSha })
        if (!agentTouched && how === 'recipe' && isUpdate(finding))
            await rememberShown(env, finding, dir, base, diff, {
                attempt: n,
                headSha,
                strength,
            })

        keepPictures(env, {
            id: finding.id,
            paths: diff.changes.map((change) => change.path),
            opening,
        })
        checkPause()

        pushed = true
        const sent = await pushBranch(env, app, dir, branch)
        if ('error' in sent) {
            const pushError = sent.error
            add({
                name: 'publish',
                ok: false,
                detail: `push failed: ${pushError}`,
                durationMs: 0,
            })
            return await conclude('error', 'open', {
                error: `push failed: ${pushError}`,
                ending: ENDINGS.refused,
            })
        }
        const beside = sent.branch !== branch
        if (beside) {
            await gitOut(env, dir, ['branch', '-M', branch, sent.branch])
            branch = sent.branch
            updateAttempt(db, finding.id, n, { branch })
        }
        note(env, finding, 'branch_pushed', { attempt: n, branch })

        if (waitsForOwner(finding))
            note(env, finding, 'proposal_body', { attempt: n, body })
        if (github) {
            const pr = await openPullRequest(
                env,
                app,
                branch,
                commitMessage(told),
                body,
            )
            if ('url' in pr) prUrl = pr.url
            if (isStopping(db, finding.id)) checkPause()
            if ('error' in pr) {
                add({
                    name: 'publish',
                    ok: pr.unusable === true,
                    detail: `pull request failed: ${pr.error}`,
                    durationMs: 0,
                    ...(pr.unusable ? { level: 'not-run' } : {}),
                })
            }
            if ('error' in pr && !pr.unusable) {
                return await conclude('error', 'needs_you', {
                    error: `the branch is pushed but the pull request failed: ${pr.error}`,
                    ending: ENDINGS.unreachable,
                    patch: { branch },
                })
            }
            if ('url' in pr) {
                note(env, finding, 'pr_opened', { attempt: n, url: prUrl })
                updateAttempt(db, finding.id, n, { prUrl })
            }
        }

        if (mergeBlocked === CI_RED)
            patchChange(db, finding.id, { why: ALREADY_RED })
        else if (isStillRed(proofs))
            patchChange(db, finding.id, { why: STILL_RED })
        else if (
            [ALREADY_RED, STILL_RED].includes(
                getChange(db, finding.id).why ?? '',
            )
        )
            patchChange(db, finding.id, { why: null })
        // Made again, it says so first.
        if (reasons.includes(BIG_JUMP) && !isRemade(db, finding.id))
            patchChange(db, finding.id, { why: BIG_JUMP })
        if (beside) patchChange(db, finding.id, { why: BESIDE })
        else if (getChange(db, finding.id).why === BESIDE)
            patchChange(db, finding.id, { why: null })
        const unlikeShown =
            beyond === 'other'
            || (beyond === 'checks'
                && mergeBlocked !== CI_RED
                && !isStillRed(proofs))
        if (unlikeShown && reasons.length > 0)
            patchChange(db, finding.id, {
                why: notAsShown(past?.news ?? null),
            })
        else if (beyond === 'rule' && reasons.length > 0)
            patchChange(db, finding.id, { why: REDO.rule })
        else if (isNotAsShown(getChange(db, finding.id).why))
            patchChange(db, finding.id, { why: null })
        if (reasons.length > 0) {
            const proposed = await conclude('proposed', 'proposed', {
                reason: reasons.join('; '),
                patch: { branch, prUrl },
            })
            if (beyond === 'doubt')
                patchChange(db, finding.id, ENDINGS.looksDifferent)
            return proposed
        }

        const waits = async (stuck: Stuck): Promise<AttemptResult> => {
            if (isCovered || isStopping(db, finding.id)) checkPause()
            const waiting = await conclude('proposed', 'proposed', {
                reason: stuck.reason,
                patch: { branch, prUrl },
            })
            const proposed = getFinding(db, finding.id) as Finding
            await settleStuck(
                env,
                proposed,
                app,
                dir,
                stuck,
                isCovered ? yes : null,
            )
            return waiting
        }
        const stoppedNow = (): Promise<Stuck | null> =>
            stoppedByRules(
                env,
                app,
                finding,
                proofs,
                () => readChange(env, app, finding, dir, base, diff),
                undefined,
                !isCovered,
            )
        let mergedSha: string
        let place: Place = 'sent'
        if (prUrl) {
            const checks = await pullRequestChecks(
                env,
                prUrl,
                workflow,
                checkPause,
            )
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
                return await waits(stuckChecks(checks))
            checkPause()
            const against = await stoppedNow()
            if (against) return await waits(against)
            checkPause()
            const merged = await mergeKept(env, finding, {
                sha: headSha,
                prUrl,
                alone: !isCovered,
                watch: watch && !isCovered,
            })
            if ('error' in merged)
                return await waits(await stuckMerge(env, prUrl, merged.error))
            mergedSha = merged.sha
        } else {
            checkPause()
            const against = await stoppedNow()
            if (against) return await waits(against)
            save()
            const delivered = await deliver(
                env,
                finding,
                app,
                branch,
                listAttempts(db, finding.id).at(-1) as Attempt,
                (commit) => {
                    checkPause()
                    startSending(env, finding, {
                        sha: commit,
                        prUrl: null,
                        alone: !isCovered,
                        watch: watch && !isCovered,
                    })
                },
                !isCovered,
            )
            if (!delivered.ok) {
                // The delivery may have stored what the page shows now, which concluding would write over.
                proofs.splice(
                    0,
                    proofs.length,
                    ...listAttempts(db, finding.id).at(-1)!.proofs,
                )
                checkPause()
                return await waits(stuckDelivery(delivered))
            }
            mergedSha = delivered.sha
            headSha = mergedSha
            place = delivered.place
            await deleteRemoteBranch(env, app, dir, branch)
        }
        await recordDelivery(env, app, finding.id, place, mergedSha)
        if (!isCovered)
            note(env, finding, 'merged_alone', {
                attempt: n,
                sha: mergedSha,
                watch,
            })
        return await conclude('merged', 'merged', {
            approved: isCovered,
            patch: {
                branch,
                prUrl,
                mergedSha,
                mergedAt: ctx.now().toISOString(),
                mergedAlone: !isCovered,
                watch: watch && !isCovered ? 'open' : 'none',
            },
        })
    } catch (error) {
        if (error instanceof Concluded) throw error
        // Stopped with something pushed: it ends as a no to a proposal, which takes it down.
        if (pushed && isStopping(db, finding.id) && !sendingOf(db, finding.id))
            return await conclude('parked', 'proposed', {
                reason: 'you stopped it',
                patch: { branch, prUrl },
            })
        // The place online did not answer: it is waited for, and that is no try.
        const lost =
            error instanceof FixError
            && error.ending === ENDINGS.unreachable
            && waitsToRetry(db, ctx, app.id)
        if (error instanceof Parked || lost) {
            const parked = await conclude('parked', 'open', {
                reason: error.message,
            })
            if (intent === 'fix') keepRetry(env, finding.id)
            return parked
        }
        const message = error instanceof Error ? error.message : String(error)
        return await conclude('error', 'open', {
            error: message,
            ...(error instanceof FixError && error.ending ?
                { ending: error.ending }
            :   {}),
        })
    } finally {
        if (dir) discard(cleanOf(dir))
    }
}

function heldBack(
    finding: Finding,
    onlineRed: boolean,
    asks: string | null,
    heldBySettings: boolean,
    doubted: boolean,
    refusedRule: string | null,
    unlike: boolean,
    proofs: readonly Proof[],
    strength: string | null,
): { failure: string; failureNext: string } {
    const why =
        finding.fix !== 'feature' && waitsForOwner(finding) ?
            isNoticed(finding) ? 'what was seen on the way always waits for you'
            :   'what a review of your app found always waits for you'
        : onlineRed ? 'its checks have not passed'
        : doubted ? 'you said no to it before, so it waits for your yes'
        : refusedRule !== null ? refusedBefore(refusedRule)
        : asks !== null ? asks
        : unlike ? 'its page needs your eyes first'
        : heldBySettings ?
            'your settings keep what the AI wrote waiting for you'
        : (
            proofs.some(
                ({ name, level }) =>
                    name === 'gate:test-integrity' && level === 'amber',
            )
        ) ?
            'the AI also changed the checks of your app, so they alone cannot prove it'
        : strength === 'started' ?
            'your app has no checks of its own, only its opening was seen'
        : strength !== null && strength !== 'strong' ?
            'your app has no checks of its own, and it was not seen to open'
        :   'your settings keep this kind of change waiting for you'
    return heldFor(why)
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
            `SELECT action, detail FROM events WHERE finding_id = ? AND action IN ('reject', 'undo', 'reverted_by_watch', 'redo') ORDER BY id DESC LIMIT 3`,
        )
        .all(findingId)
    const reasons = rows
        .map((row) => {
            const detail = JSON.parse(row.detail) as { reason?: string } | null
            return detail?.reason ? `${row.action}: ${detail.reason}` : null
        })
        .filter(Boolean)
    const last = listAttempts(env.db, findingId).findLast(
        ({ outcome }) => outcome !== null,
    )
    if (
        last?.outcome
        && ['failed_gate', 'agent_failed', 'error'].includes(last.outcome)
    )
        reasons.push(
            [
                `the last try failed: ${last.error ?? last.outcome}`,
                ...last.proofs
                    .filter((proof) => !proof.ok && proof.level !== 'not-run')
                    .map((proof) => tail(proof.detail, 12)),
            ].join('\n'),
        )
    return reasons.length ? reasons.join('\n') : null
}

export { DAY }
