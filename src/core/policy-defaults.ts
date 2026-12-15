import type { Mode, Policy, Tier } from './types.ts'

export const TIER_MODE: Record<Tier, Mode> = {
    prod: 'auto',
    side: 'auto',
    archived: 'report',
}

export const DEFAULT_AUTO_MERGE = [
    'deps/outdated:patch',
    'deps/outdated:minor',
    'deps/flake-input-stale',
    'deps/lockfile-drift',
    'security/vuln',
]

export function tierDefaults(tier: Tier): Partial<Policy> {
    return { mode: TIER_MODE[tier], autoMerge: DEFAULT_AUTO_MERGE }
}
