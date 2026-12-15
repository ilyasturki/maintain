import type { Db } from '../core/db.ts'
import { type Finding, getFinding } from '../core/finding.ts'
import { type Json, ACTIVE_STATES } from '../core/types.ts'
import { findingLink, proofLine } from './text.ts'
import type { Item, Message } from './types.ts'

const MAX_PER_SECTION = 5

type EventRow = {
    id: number
    appId: string | null
    findingId: string | null
    actor: string
    action: string
    detail: string
}

export const IMMEDIATE_REASONS: Record<string, string> = {
    needs_you: 'needs_you',
    reverted: 'reverted',
}

export function immediateReason(action: string, detail: Json): string | null {
    if (action === 'detected') {
        const severity = (detail as { severity?: string } | null)?.severity
        return severity === 'critical' ? 'critical' : null
    }
    return IMMEDIATE_REASONS[action] ?? null
}

export type Digest = {
    message: Message
    lastEventId: number
    counts: {
        open: number
        fresh: number
        merged: number
        failed: number
    }
}

function eventsSince(db: Db, cursor: number): EventRow[] {
    return db
        .query<EventRow, [number]>(
            `SELECT id, app_id AS appId, finding_id AS findingId, actor, action, detail
             FROM events WHERE id > ? ORDER BY id`,
        )
        .all(cursor)
}

function alreadyPushed(db: Db, findingId: string, reason: string): boolean {
    return (
        db
            .query(
                `SELECT 1 FROM notifications WHERE finding_id = ? AND (reason = ? OR reason LIKE 'down:%')`,
            )
            .get(findingId, reason) !== null
    )
}

function activeCount(db: Db): number {
    return (
        db
            .query<{ n: number }, string[]>(
                `SELECT COUNT(*) AS n FROM findings WHERE state IN (${ACTIVE_STATES.map(() => '?').join(', ')})`,
            )
            .get(...ACTIVE_STATES)?.n ?? 0
    )
}

function failedRuns(db: Db, sinceIso: string | null): Item[] {
    const rows = db
        .query<
            { appId: string; detector: string; error: string | null },
            [string]
        >(
            `SELECT app_id AS appId, detector, MAX(error) AS error FROM runs
             WHERE ok = 0 AND started_at > ? GROUP BY app_id, detector
             ORDER BY app_id, detector`,
        )
        .all(sinceIso ?? '')
    return rows.map((r) => ({
        appId: r.appId,
        findingId: null,
        text: `${r.appId}: ${r.detector} could not run (${(r.error ?? 'unknown error').split('\n')[0]?.slice(0, 120)})`,
        link: null,
    }))
}

export function buildDigest(
    db: Db,
    options: {
        cursor: number
        sinceIso: string | null
        baseUrl: string | null
    },
): Digest | null {
    const events = eventsSince(db, options.cursor)
    const lastEventId = events.at(-1)?.id ?? options.cursor
    const sections: Record<string, Item[]> = {
        needsYou: [],
        merged: [],
        failed: [],
        newHigh: [],
    }
    const seen = new Set<string>()
    const counts = { open: activeCount(db), fresh: 0, merged: 0, failed: 0 }

    const add = (section: string, finding: Finding, what: string): void => {
        const key = `${section}:${finding.id}`
        if (seen.has(key)) return
        seen.add(key)
        sections[section]?.push({
            appId: finding.appId,
            findingId: finding.id,
            text: `${finding.appId}: ${what} ${finding.title} (${proofLine(db, finding)})`,
            link: findingLink(options.baseUrl, finding.id),
        })
    }

    let deployed = 0
    for (const event of events) {
        if (event.action === 'detected') counts.fresh++
        if (event.action === 'merged') counts.merged++
        if (event.action === 'deploy_verified' && event.appId) {
            const version = (JSON.parse(event.detail) as { version?: string })
                .version
            sections.merged?.push({
                appId: event.appId,
                findingId: null,
                text: `${event.appId} ${version ?? 'a new version'} is live and healthy`,
                link: null,
            })
            deployed++
            continue
        }
        if (!event.findingId) continue
        const finding = getFinding(db, event.findingId)
        if (!finding) continue
        const detail = JSON.parse(event.detail) as Json
        const reason = immediateReason(event.action, detail)
        const pushed = reason !== null && alreadyPushed(db, finding.id, reason)
        if (
            (event.action === 'proposed' || event.action === 'needs_you')
            && finding.state === event.action
            && !pushed
        )
            add(
                'needsYou',
                finding,
                event.action === 'proposed' ? 'fix to approve:' : 'needs you:',
            )
        else if (event.action === 'merged' && event.actor !== 'user')
            add('merged', finding, 'merged alone:')
        else if (
            ['gave_up', 'failed_gate', 'agent_failed', 'reverted'].includes(
                event.action,
            )
            && !pushed
        ) {
            counts.failed++
            add(
                'failed',
                finding,
                event.action === 'reverted' ? 'reverted:' : 'gave up on',
            )
        } else if (
            event.action === 'detected'
            && ['critical', 'high'].includes(
                (detail as { severity?: string } | null)?.severity ?? '',
            )
            && (ACTIVE_STATES as readonly string[]).includes(finding.state)
            && !pushed
        )
            add('newHigh', finding, `new ${finding.severity}:`)
    }
    const runs = failedRuns(db, options.sinceIso)
    counts.failed += runs.length
    sections.failed?.push(...runs)

    const total = Object.values(sections).reduce((n, s) => n + s.length, 0)
    if (total === 0) return null

    const parts: string[] = []
    const needs = sections.needsYou?.length ?? 0
    if (needs > 0) parts.push(`${needs} need${needs === 1 ? 's' : ''} you`)
    if (counts.merged > 0) parts.push(`${counts.merged} merged`)
    if (deployed > 0) parts.push(`${deployed} deployed`)
    if (counts.failed > 0) parts.push(`${counts.failed} failed`)
    const high = sections.newHigh?.length ?? 0
    if (parts.length === 0 && high > 0)
        parts.push(`${high} new high or critical`)

    const heading: Record<string, string> = {
        needsYou: 'Needs you',
        merged: 'Merged alone',
        failed: 'Failed',
        newHigh: 'New high or critical findings',
    }
    const lines: string[] = []
    for (const [name, items] of Object.entries(sections)) {
        if (items.length === 0) continue
        lines.push(heading[name] as string)
        for (const item of items.slice(0, MAX_PER_SECTION))
            lines.push(`- ${item.text}${item.link ? ` ${item.link}` : ''}`)
        if (items.length > MAX_PER_SECTION)
            lines.push(`  +${items.length - MAX_PER_SECTION} more`)
        lines.push('')
    }
    lines.push(
        `${counts.open} open · ${counts.fresh} new · ${counts.merged} merged · ${counts.failed} failed`,
    )
    return {
        lastEventId,
        counts,
        message: {
            kind: 'digest',
            title: `maintain: ${parts.join(', ')}`,
            body: lines.join('\n'),
            link: options.baseUrl ? `${options.baseUrl}/` : null,
            priority: 'default',
            sections,
        },
    }
}
