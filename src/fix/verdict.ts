import type { Proof } from '../core/attempts.ts'
import { type Finding, waitsForOwner } from '../core/finding.ts'
import { freedomOfMode } from '../core/focus.ts'
import type { Mode, Policy } from '../core/types.ts'
import { matchesAutoMerge } from './eligibility.ts'

export type VerdictInput = {
    finding: Pick<Finding, 'watcher' | 'detector' | 'kind' | 'evidence' | 'fix'>
    policy: Pick<Policy, 'mode' | 'freedom' | 'autoMerge' | 'agentAutoMerge'>
    modeChosen: boolean
    proofStrength: string
    proofNote?: string
    agentTouched: boolean
    bugProven?: boolean
    extraBlockers?: string[]
}

export type Verdict = {
    action: 'merge-alone' | 'propose'
    reasons: string[]
}

export const DOUBTED = 'the owner said no to it before, and why'

export const refusedOnce = (rule: string): string =>
    `an earlier try went against the owner's rule "${rule}"`

export const BIG_JUMP =
    'This update changes more than usual, so it waits for you.'

export const BESIDE =
    'Someone else added work to the earlier try, so it is left as it was and this one was made apart.'

const SINCE_YOUR_YES =
    'Your app changed since your yes, and made again on top of that, this is not quite what you were shown.'
const LOOK_AGAIN = 'Look at it again.'

export const notAsShown = (news: string | null): string =>
    [SINCE_YOUR_YES, news, LOOK_AGAIN].filter(Boolean).join(' ')

export const NOT_AS_SHOWN = notAsShown(null)

export const isNotAsShown = (why: string | null): boolean =>
    why !== null && why.startsWith(SINCE_YOUR_YES)

export const ALREADY_RED =
    'The checks that run online already fail on your app, so they cannot tell whether this change is fine.'

export const STILL_RED =
    'The checks of your app already failed without it, and nothing more fails with it.'

export const isStillRed = (proofs: Proof[]): boolean =>
    proofs.some(({ name, level }) => name === 'gate:proof' && level === 'amber')

export function isBigJump(
    finding: Pick<Finding, 'kind' | 'evidence'>,
): boolean {
    const evidence = finding.evidence as { class?: unknown } | null
    return /(^|-)major($|-)/.test(finding.kind) || evidence?.class === 'major'
}

export function modeOf(policy: { mode: Mode }, chosen: boolean): string {
    return chosen ? `the policy mode is ${policy.mode}` : 'no mode chosen yet'
}

export function decide(input: VerdictInput): Verdict {
    const { finding, policy } = input
    const reasons: string[] = []
    if (finding.fix !== 'feature' && waitsForOwner(finding) && !input.bugProven)
        reasons.push(
            'a finding from the review is never merged without the owner',
        )
    const freedom = policy.freedom ?? freedomOfMode(policy.mode)
    if (finding.fix === 'feature' && freedom !== 'everything')
        reasons.push('something new goes online alone only with full freedom')
    if (freedom === 'small' && isBigJump(finding)) reasons.push(BIG_JUMP)
    if (policy.mode !== 'auto') reasons.push(modeOf(policy, input.modeChosen))
    if (!matchesAutoMerge(policy.autoMerge, finding))
        reasons.push('the kind is not in autoMerge')
    if (
        input.proofStrength !== 'strong'
        && !(input.proofStrength === 'started' && freedom === 'everything')
    )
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
        action: 'propose',
        reasons,
    }
}
