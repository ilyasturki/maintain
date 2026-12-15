import type { FindingSummary } from '../api/types.ts'
import { SEVERITIES, type Tier } from './types.ts'

export type Ranked = {
    finding: FindingSummary
    tier: Tier
}

const TIER_ORDER: Record<Tier, number> = { prod: 0, side: 1, archived: 2 }

function isDevOnly(finding: FindingSummary): boolean {
    const scopes = finding.evidence
    if (
        finding.detector !== 'security/vuln'
        || typeof scopes !== 'object'
        || scopes === null
        || Array.isArray(scopes)
    )
        return false
    const counts = scopes.scopes
    if (typeof counts !== 'object' || counts === null || Array.isArray(counts))
        return false
    return (
        Number(counts['development only'] ?? 0) > 0
        && Number(counts['used in production'] ?? 0) === 0
        && Number(counts['use unknown'] ?? 0) === 0
    )
}

export function fixReadiness(
    finding: FindingSummary,
): 'ready' | 'agent' | 'you' {
    if (finding.state === 'proposed') return 'ready'
    if (finding.fix === 'deterministic' && finding.recipe) return 'ready'
    if (finding.fix === 'agent') return 'agent'
    return 'you'
}

const READINESS_ORDER = { ready: 0, agent: 1, you: 2 }

export function rankKey(item: Ranked): (number | string)[] {
    return [
        TIER_ORDER[item.tier],
        isDevOnly(item.finding) ? 1 : 0,
        SEVERITIES.indexOf(item.finding.severity),
        READINESS_ORDER[fixReadiness(item.finding)],
        item.finding.detector === 'hygiene/no-remote' ? 0 : 1,
        item.finding.appId,
        item.finding.id,
    ]
}

export function compareRanked(a: Ranked, b: Ranked): number {
    const left = rankKey(a)
    const right = rankKey(b)
    for (let i = 0; i < left.length; i++) {
        const l = left[i] as number | string
        const r = right[i] as number | string
        if (l < r) return -1
        if (l > r) return 1
    }
    return 0
}

function causeKey(finding: FindingSummary): string {
    const evidence = finding.evidence
    const reason =
        typeof evidence === 'object' && evidence !== null ?
            (evidence as Record<string, unknown>).reason
        :   undefined
    if (
        finding.detector === 'hygiene/no-remote'
        || (finding.detector === 'ci/not-running' && reason === 'no-remote')
    )
        return 'no-remote'
    return `${finding.detector}|${finding.title}`
}

export type Cause = {
    key: string
    head: Ranked
    apps: string[]
    findings: FindingSummary[]
}

export function causesOf(items: Ranked[]): Cause[] {
    const sorted = items.toSorted(compareRanked)
    const causes = new Map<string, Cause>()
    for (const item of sorted) {
        const key = causeKey(item.finding)
        const known = causes.get(key)
        if (known) {
            if (!known.apps.includes(item.finding.appId))
                known.apps.push(item.finding.appId)
            known.findings.push(item.finding)
        } else
            causes.set(key, {
                key,
                head: item,
                apps: [item.finding.appId],
                findings: [item.finding],
            })
    }
    return [...causes.values()]
}
