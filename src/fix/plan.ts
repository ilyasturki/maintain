import { getFinding } from '../core/finding.ts'
import { loadConfigs, resolveFixLimits, resolvePolicy } from '../core/policy.ts'
import { tierDefaults } from '../core/policy-defaults.ts'
import { loadGlobalSettings } from '../daemon/global.ts'
import { buildLimits } from '../review/build.ts'
import { appById, parkedUntil } from './attempt.ts'
import { branchFor } from './clone.ts'
import { checkEligibility, matchesAutoMerge } from './eligibility.ts'
import { FixError, type FixEnv } from './env.ts'
import { detectProof, displayCommand } from './proof.ts'

export type Plan = {
    findingId: string
    eligible: boolean
    reason: string | null
    how: 'recipe' | 'agent'
    branch: string
    proof: { command: string; strength: string; source: string }
    outcome: string
    limits: Record<string, number>
    steps: string[]
}

export async function planFix(
    env: FixEnv,
    findingId: string,
    force: boolean,
): Promise<Plan> {
    const finding = getFinding(env.db, findingId)
    if (!finding) throw new FixError(`no finding ${findingId}`)
    const app = appById(env, finding.appId)
    const { policy } = await resolvePolicy(
        env.ctx,
        app,
        env.configDir,
        tierDefaults,
    )
    const review = (await loadGlobalSettings(env.ctx, env.configDir)).review
    const resolved = await resolveFixLimits(env.ctx, app, env.configDir)
    const limits =
        finding.fix === 'feature' ? buildLimits(resolved, review) : resolved
    const { repo } = await loadConfigs(env.ctx, app, env.configDir)
    const eligibility = checkEligibility(
        env.db,
        env.ctx.now(),
        app,
        finding,
        policy,
        limits,
        force,
        review,
    )
    const proof = await detectProof(env.ctx, app.path, repo.verify)
    const how = finding.fix === 'agent' || !finding.recipe ? 'agent' : 'recipe'
    const parked = how === 'agent' ? parkedUntil(env) : null
    const reasons: string[] = []
    if (finding.watcher === 'review')
        reasons.push(
            'a finding from the review is never merged without the owner',
        )
    if (policy.mode !== 'auto')
        reasons.push(`the policy mode is ${policy.mode}`)
    if (!matchesAutoMerge(policy.autoMerge, finding))
        reasons.push('the kind is not in autoMerge')
    if (proof.strength !== 'strong')
        reasons.push(`the proof is ${proof.strength}`)
    const outcome =
        reasons.length === 0 ?
            app.remote ?
                'merged alone once the pull request checks are green'
            :   'merged alone by fast-forward'
        :   `proposed only: ${reasons.join('; ')}`
    return {
        findingId,
        eligible: eligibility.ok && !parked,
        reason:
            eligibility.ok ?
                parked ? `the agent queue is parked until ${parked}`
                :   null
            :   eligibility.reason,
        how,
        branch: branchFor(finding.kind, finding.id),
        proof: {
            command: displayCommand(proof.argv) || 'none',
            strength: proof.strength,
            source: proof.source,
        },
        outcome,
        limits: { ...limits },
        steps: [
            'clone and branch from the default branch',
            'baseline proof on the untouched base',
            how === 'recipe' ?
                `run ${finding.recipe?.commands.length ?? 0} recipe commands`
            :   'run the agent',
            'gates: paths, tests, secrets, proof, detector, no new findings',
            app.remote ?
                'push, open a pull request'
            :   'push the branch to the app path',
            outcome,
        ],
    }
}
