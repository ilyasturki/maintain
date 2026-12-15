import type { Policy, Tier } from './types.ts'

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
