import type { Policy, Tier } from './types.ts'

export const ANY_OWN_CHANGE = '*'

export const DEFAULT_AUTO_MERGE = [
    ANY_OWN_CHANGE,
    'ci/bot-pr:patch',
    'ci/bot-pr:minor',
    'ci/bot-pr:close',
]

export function tierDefaults(tier: Tier): Partial<Policy> {
    void tier
    return { autoMerge: DEFAULT_AUTO_MERGE }
}
