import { type Finding, waitsForOwner } from '../core/finding.ts'
import type { Mode, Policy } from '../core/types.ts'
import { matchesAutoMerge } from './eligibility.ts'

export type VerdictInput = {
    finding: Pick<Finding, 'watcher' | 'detector' | 'kind' | 'evidence'>
    policy: Pick<Policy, 'mode' | 'autoMerge' | 'agentAutoMerge'>
    modeChosen: boolean
    proofStrength: string
    proofNote?: string
    agentTouched: boolean
    extraBlockers?: string[]
}

export type Verdict = {
    action: 'merge-alone' | 'propose' | 'report'
    reasons: string[]
}

export function modeOf(policy: { mode: Mode }, chosen: boolean): string {
    return chosen ? `the policy mode is ${policy.mode}` : 'no mode chosen yet'
}

export function decide(input: VerdictInput): Verdict {
    const { finding, policy } = input
    const reasons: string[] = []
    if (waitsForOwner(finding))
        reasons.push(
            'a finding from the review is never merged without the owner',
        )
    if (policy.mode !== 'auto') reasons.push(modeOf(policy, input.modeChosen))
    if (!matchesAutoMerge(policy.autoMerge, finding as Finding))
        reasons.push('the kind is not in autoMerge')
    if (input.proofStrength !== 'strong')
        reasons.push(
            `the proof is ${input.proofStrength}${input.proofNote ? ` (${input.proofNote})` : ''}`,
        )
    if (input.agentTouched && !policy.agentAutoMerge)
        reasons.push(
            'an agent wrote part of this fix, and agentAutoMerge is off for this app',
        )
    reasons.push(...(input.extraBlockers ?? []))
    if (reasons.length === 0) return { action: 'merge-alone', reasons }
    return {
        action: policy.mode === 'report' ? 'report' : 'propose',
        reasons,
    }
}
