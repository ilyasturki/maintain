import { listFindings } from '../api/queries.ts'
import type { FindingFilters, FindingSummary } from '../api/types.ts'
import type { Db } from '../core/db.ts'
import {
    type Cause,
    type Ranked,
    causesOf,
    compareRanked,
    fixReadiness,
} from '../core/rank.ts'
import { listApps } from '../core/registry.ts'
import { SEVERITIES } from '../core/types.ts'
import { type Style, paint, table, stripAnsi } from './format.ts'

export function rankedFindings(db: Db, filters: FindingFilters): Ranked[] {
    const tiers = new Map(listApps(db).map((a) => [a.id, a.tier]))
    return listFindings(db, filters)
        .map((finding) => ({
            finding,
            tier: tiers.get(finding.appId) ?? 'side',
        }))
        .toSorted(compareRanked)
}

const NEXT_STEP = {
    ready: 'fix ready',
    agent: 'an agent can fix it',
    you: 'needs you',
}

export type TodayLine = {
    severity: string
    apps: string[]
    title: string
    next: string
    findings: string[]
}

export function todayLines(causes: Cause[], top = 5): TodayLine[] {
    return causes.slice(0, top).map((cause) => ({
        severity: cause.head.finding.severity,
        apps: cause.apps,
        title: cause.head.finding.title,
        next: NEXT_STEP[fixReadiness(cause.head.finding)],
        findings: cause.findings.map((f) => f.id),
    }))
}

export function countsLine(findings: FindingSummary[]): string {
    if (findings.length === 0) return 'nothing open'
    const apps = new Set(findings.map((f) => f.appId)).size
    const bySeverity = SEVERITIES.map(
        (s) => [s, findings.filter((f) => f.severity === s).length] as const,
    )
        .filter(([, n]) => n > 0)
        .map(([s, n]) => `${n} ${s}`)
    return `${findings.length} open finding${findings.length === 1 ? '' : 's'} on ${apps} app${apps === 1 ? '' : 's'} (${bySeverity.join(', ')}): \`maintain findings\` lists them`
}

export function todayText(
    style: Style,
    items: Ranked[],
    label: (id: string) => string = (id) => id,
    top = 5,
): string {
    const lines = todayLines(causesOf(items), top)
    const rows = lines.map((l) => [
        l.severity === 'critical' || l.severity === 'high' ?
            paint(style, 'red', l.severity)
        :   l.severity,
        l.apps.length > 1 ? `×${l.apps.length} apps` : label(l.apps[0] ?? ''),
        `${l.title} — ${l.next}`,
    ])
    const counts = countsLine(items.map((i) => i.finding))
    return [
        ...(rows.length > 0 ?
            [table(rows, stripAnsi, [2])]
        :   ['Nothing to do today.']),
        counts,
    ].join('\n')
}
