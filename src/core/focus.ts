import type { Finding } from './finding.ts'
import type { Focus, Freedom, Mode } from './types.ts'

export type Lane = 'security' | 'breakage' | 'bug' | 'update' | 'new' | 'other'

type Sorted = Pick<Finding, 'watcher' | 'detector' | 'kind' | 'fix'>

export function laneOf(finding: Sorted): Lane {
    if (finding.fix === 'feature') return 'new'
    switch (finding.watcher) {
        case 'security':
            return finding.kind === 'unpinned-actions' ? 'other' : 'security'
        case 'review':
            return (
                finding.kind === 'security' ? 'security'
                : finding.kind === 'bug' ? 'bug'
                : 'other'
            )
        case 'jobs':
            return finding.kind === 'agent' ? 'other' : 'breakage'
        case 'ci':
            return finding.fix === 'merge-pr' ? 'update' : 'breakage'
        case 'prod':
            return 'breakage'
        case 'deps':
        case 'release':
            return 'update'
        case 'hygiene':
            return 'other'
    }
}

const LANES: Record<Focus, Lane[]> = {
    maintain: ['security', 'breakage', 'update'],
    fix: ['breakage', 'bug'],
    build: ['breakage', 'security'],
}

export function laneRank(focus: Focus, finding: Sorted): number | null {
    const rank = LANES[focus].indexOf(laneOf(finding))
    return rank < 0 ? null : rank
}

export type Kind = 'update' | 'repair' | 'new'

export function kindOf(finding: Sorted): Kind {
    const lane = laneOf(finding)
    return (
        lane === 'new' ? 'new'
        : lane === 'update' ? 'update'
        : 'repair'
    )
}

export const freedomOfMode = (mode: Mode): Freedom =>
    mode === 'auto' ? 'small' : 'ask'

export const modeOfFreedom = (freedom: Freedom): Mode =>
    freedom === 'ask' ? 'propose' : 'auto'
