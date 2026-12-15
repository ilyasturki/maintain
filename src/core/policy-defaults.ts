import type { Mode, Policy, Tier } from './types.ts'

export const RECOMMENDED_MODE: Record<Tier, Mode> = {
    prod: 'propose',
    side: 'auto',
    archived: 'report',
}

export const DEFAULT_AUTO_MERGE = [
    'deps/outdated:patch',
    'deps/outdated:minor',
    'deps/flake-input-stale',
    'deps/lockfile-drift',
    'security/vuln',
    'hygiene/no-gitignore',
]

export function tierDefaults(tier: Tier): Partial<Policy> {
    void tier
    return { autoMerge: DEFAULT_AUTO_MERGE }
}
