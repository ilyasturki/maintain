import { getFinding } from '../core/finding.ts'
import { loadConfigs, resolveFixLimits, resolvePolicy } from '../core/policy.ts'
import type { Mode, Policy } from '../core/types.ts'
import type { Finding } from '../core/finding.ts'
import { tierDefaults } from '../core/policy-defaults.ts'
import { loadGlobalSettings } from '../daemon/global.ts'
import { buildLimits } from '../review/build.ts'
import { appById } from './attempt.ts'
import { targetApp } from './clone.ts'
import { branchFor } from './clone.ts'
import { nextStep } from './eligibility.ts'
import { FixError, type FixEnv } from './env.ts'
import { evidenceOf, holdReasons } from './merge-pr.ts'
import { detectProof, displayCommand, proofFocus } from './proof.ts'
import { alwaysAsks } from './always-asks.ts'
import { decide } from './verdict.ts'

export type Plan = {
    findingId: string
    eligible: boolean
    alone: boolean
    reason: string | null
    how: 'recipe' | 'agent'
    branch: string
    proof: {
        command: string
        strength: string
        source: string
        note?: string
    }
    outcome: string
    limits: Record<string, number>
    steps: string[]
}

export async function planFix(
    env: FixEnv,
    findingId: string,
    force: boolean,
    modeOverride?: Mode,
): Promise<Plan> {
    const finding = getFinding(env.db, findingId)
    if (!finding) throw new FixError(`no finding ${findingId}`)
    const app = targetApp(appById(env, finding.appId), finding)
    const resolved = await resolvePolicy(
        env.ctx,
        app,
        env.configDir,
        tierDefaults,
    )
    const review = (await loadGlobalSettings(env.ctx, env.configDir)).review
    const fixLimits = await resolveFixLimits(env.ctx, app, env.configDir)
    const limits =
        finding.fix === 'feature' ? buildLimits(fixLimits, review) : fixLimits
    const unchosen = !resolved.modeChosen && !modeOverride
    // A mode tried on for size previews an app that has no job yet.
    const previewed: typeof app =
        modeOverride && !app.focus ? { ...app, focus: 'maintain' } : app
    const policy =
        modeOverride ?
            { ...resolved.policy, mode: modeOverride }
        :   resolved.policy
    const { repo } = await loadConfigs(env.ctx, app, env.configDir)
    const next = nextStep(
        env.db,
        env.ctx.now(),
        previewed,
        finding,
        policy,
        limits,
        { force, review },
    )
    const eligibility =
        next.will === 'run' ?
            { ok: true, reason: null }
        :   { ok: false, reason: next.reason }
    if (finding.fix === 'merge-pr')
        return botPrPlan(finding, policy, !unchosen, eligibility, limits)
    const proof = await detectProof(
        env.ctx,
        app.path,
        repo.verify,
        app.stacks,
        proofFocus(finding),
    )
    const how = finding.fix === 'agent' || !finding.recipe ? 'agent' : 'recipe'
    const asks = alwaysAsks(finding)
    const verdict = decide({
        finding,
        policy,
        modeChosen: !unchosen,
        proofStrength: proof.strength,
        ...(proof.note ? { proofNote: proof.note } : {}),
        agentTouched: how === 'agent',
        extraBlockers: asks === null ? [] : [asks],
    })
    const reasons = verdict.reasons
    const outcome =
        reasons.length === 0 ?
            app.remote ?
                'merged alone once the pull request checks are green'
            :   'merged alone'
        :   `proposed only: ${reasons.join('; ')}`
    return {
        findingId,
        eligible: eligibility.ok,
        alone: eligibility.ok && verdict.action === 'merge-alone',
        reason: eligibility.reason,
        how,
        branch: branchFor(finding.kind, finding.id),
        proof: {
            command: displayCommand(proof.argv) || 'none',
            strength: proof.strength,
            source: proof.source,
            ...(proof.note ? { note: proof.note } : {}),
        },
        outcome,
        limits: { ...limits },
        steps: [
            'clone and branch from the default branch',
            'baseline proof on the untouched base',
            how === 'recipe' ?
                `write ${finding.recipe?.writes?.map((w) => w.path).join(', ') || 'no files'} and run ${finding.recipe?.commands.length ?? 0} recipe commands`
            :   'run the agent',
            'gates: paths, tests, secrets, proof, detector, no new findings',
            app.remote ?
                'push, open a pull request'
            :   'push the branch to the app path',
            outcome,
        ],
    }
}

function botPrPlan(
    finding: Finding,
    policy: Policy,
    modeChosen: boolean,
    eligibility: { ok: boolean; reason: string | null },
    limits: Record<string, number>,
): Plan {
    const evidence = evidenceOf(finding)
    const closing = evidence.action === 'close'
    const reasons = holdReasons(finding, policy, modeChosen)
    const verb = closing ? 'closed with a comment saying why' : 'squash-merged'
    const outcome =
        reasons.length === 0 ?
            `${verb} alone once every gate still holds`
        :   `proposed only: ${reasons.join('; ')}`
    return {
        findingId: finding.id,
        eligible: eligibility.ok,
        alone: eligibility.ok && reasons.length === 0,
        reason: eligibility.reason,
        how: 'recipe',
        branch: String((evidence as { headRef?: string }).headRef ?? ''),
        proof: {
            command: 'the gates of the robot pull request',
            strength: 'strong',
            source: 'GitHub',
        },
        outcome,
        limits: { ...limits },
        steps: [
            'read the pull request, its files, commits and checks again from GitHub',
            'check every gate in plain words',
            closing ?
                'close the pull request with a one-line comment'
            :   'merge the judged commit only (a push after the judgement stops the merge)',
            outcome,
        ],
    }
}
