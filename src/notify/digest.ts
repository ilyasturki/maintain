import { BRAND } from '../core/brand.ts'
import type { Db } from '../core/db.ts'
import { type Finding, getFinding } from '../core/finding.ts'
import {
    type Json,
    ACTIVE_STATES,
    SEVERITIES,
    type Tier,
} from '../core/types.ts'
import {
    appLink,
    doneSentence,
    failedSentence,
    findingLink,
    foundSentence,
    needsSentence,
    plain,
    plainReason,
    undoneSentence,
} from './text.ts'
import type { Item, Message } from './types.ts'

const MAX_PER_SECTION = 5
const TOP_FIRST_DIGEST = 3
const TIER_RANK: Record<Tier, number> = { prod: 0, side: 1, archived: 2 }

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
    proposed: 'ready',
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
}

export type DigestOptions = {
    cursor: number
    sinceIso: string | null
    baseUrl: string | null
    newApps?: string[]
    baselineOf?(appId: string | null): number
    tierOf?(appId: string): Tier
}

type Ranked = Item & { severity: number; tier: number }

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
                `SELECT 1 FROM pushed WHERE finding_id = ? AND reason = ?
                 UNION ALL
                 SELECT 1 FROM notifications WHERE finding_id = ? AND reason LIKE 'down:%'`,
            )
            .get(findingId, reason, findingId) !== null
    )
}

function severityRank(severity: string): number {
    const at = (SEVERITIES as readonly string[]).indexOf(severity)
    return at === -1 ? SEVERITIES.length : at
}

function couldNotRun(db: Db, sinceIso: string | null): string | null {
    const rows = db
        .query<
            { appId: string; detector: string; error: string | null },
            [string]
        >(
            `SELECT app_id AS appId, detector, error FROM runs
             WHERE ok = 0 AND started_at > ?`,
        )
        .all(sinceIso ?? '')
    if (rows.length === 0) return null
    const checks = new Set(rows.map((r) => r.detector)).size
    const apps = new Set(rows.map((r) => r.appId)).size
    const reasons = new Map<string, number>()
    for (const row of rows) {
        const reason = plainReason(row.error)
        reasons.set(reason, (reasons.get(reason) ?? 0) + 1)
    }
    const [top] = [...reasons.entries()].toSorted((a, b) => b[1] - a[1])
    const others = reasons.size - 1
    return `${things(checks, 'check')} could not run on ${things(apps, 'app')}: ${top?.[0]}${others > 0 ? ` (and ${things(others, 'other reason')})` : ''}.`
}

const things = (n: number, one: string): string =>
    `${n} ${one}${n === 1 ? '' : 's'}`

const titled = (title: string): string => {
    const said = plain(title)
    return /[.!?]$/.test(said) ? said : `${said}.`
}

const byRank = (a: Ranked, b: Ranked): number =>
    a.severity - b.severity || a.tier - b.tier

function watchedSummary(
    db: Db,
    apps: string[],
    tierOf: (appId: string) => Tier,
    baseUrl: string | null,
    baselineOf: (appId: string | null) => number,
): { lines: Ranked[]; top: Ranked[] } {
    const lines: Ranked[] = []
    const top: Ranked[] = []
    for (const appId of apps) {
        const findings = db
            .query<Finding, [string, ...(string | number)[]]>(
                `SELECT id FROM findings WHERE app_id = ? AND state IN (${ACTIVE_STATES.map(() => '?').join(', ')})
                 AND EXISTS (SELECT 1 FROM events WHERE finding_id = findings.id AND action = 'detected' AND id <= ?)`,
            )
            .all(appId, ...ACTIVE_STATES, baselineOf(appId))
            .map((row) => getFinding(db, row.id))
            .filter((f): f is Finding => f !== null)
        if (findings.length === 0) continue
        const worst = Math.min(...findings.map((f) => severityRank(f.severity)))
        lines.push({
            appId,
            findingId: null,
            text: `${appId}: ${things(findings.length, 'thing')} to take care of${worst <= 1 ? ', some of them serious' : ''}.`,
            link: appLink(baseUrl, appId),
            severity: worst,
            tier: TIER_RANK[tierOf(appId)],
        })
        for (const f of findings)
            top.push({
                appId,
                findingId: f.id,
                text: `${appId}: ${titled(f.title)}`,
                link: findingLink(baseUrl, f.id),
                severity: severityRank(f.severity),
                tier: TIER_RANK[tierOf(appId)],
            })
    }
    return {
        lines: lines.toSorted(byRank),
        top: top.toSorted(byRank).slice(0, TOP_FIRST_DIGEST),
    }
}

export function buildDigest(db: Db, options: DigestOptions): Digest | null {
    const tierOf = options.tierOf ?? (() => 'side' as Tier)
    const baselineOf = options.baselineOf ?? (() => 0)
    const events = eventsSince(db, options.cursor)
    const lastEventId = events.at(-1)?.id ?? options.cursor
    const sections: Record<string, Ranked[]> = {
        needsYou: [],
        done: [],
        failed: [],
        found: [],
    }
    const seen = new Set<string>()

    const add = (section: string, finding: Finding, said: string): void => {
        const key = `${section}:${finding.id}`
        if (seen.has(key)) return
        seen.add(key)
        sections[section]?.push({
            appId: finding.appId,
            findingId: finding.id,
            text: `${finding.appId}: ${said}`,
            link: findingLink(options.baseUrl, finding.id),
            severity: severityRank(finding.severity),
            tier: TIER_RANK[tierOf(finding.appId)],
        })
    }

    for (const event of events) {
        if (event.id <= baselineOf(event.appId)) continue
        if (event.action === 'deploy_verified' && event.appId) {
            const { version } = JSON.parse(event.detail) as { version?: string }
            sections.done?.push({
                appId: event.appId,
                findingId: null,
                text: `${event.appId}: ${version ? `version ${version}` : 'the new version'} is online and your site works.`,
                link: appLink(options.baseUrl, event.appId),
                severity: 0,
                tier: 0,
            })
            continue
        }
        if (!event.findingId) continue
        const finding = getFinding(db, event.findingId)
        if (!finding) continue
        const detail = JSON.parse(event.detail) as Json
        const reason = immediateReason(event.action, detail)
        const pushed = reason !== null && alreadyPushed(db, finding.id, reason)
        if (pushed) continue
        if (
            (event.action === 'proposed' || event.action === 'needs_you')
            && finding.state === event.action
        )
            add('needsYou', finding, needsSentence(db, finding))
        else if (event.action === 'merged' && event.actor !== 'user')
            add('done', finding, doneSentence(db, finding))
        else if (event.action === 'reverted' && event.actor !== 'user')
            add('failed', finding, undoneSentence(db, finding))
        else if (
            ['gave_up', 'failed_gate', 'agent_failed'].includes(event.action)
        )
            add('failed', finding, failedSentence(db, finding))
        else if (
            event.action === 'detected'
            && ['critical', 'high'].includes(
                (detail as { severity?: string } | null)?.severity ?? '',
            )
            && (ACTIVE_STATES as readonly string[]).includes(finding.state)
        )
            add('found', finding, foundSentence(finding))
    }
    const unrun = couldNotRun(db, options.sinceIso)
    const watched = watchedSummary(
        db,
        options.newApps ?? [],
        tierOf,
        options.baseUrl,
        baselineOf,
    )
    const detail: Record<string, Ranked[]> = {
        needsYou: (sections.needsYou ?? []).toSorted(byRank),
        done: (sections.done ?? []).toSorted(byRank),
        failed: (sections.failed ?? []).toSorted(byRank),
        found: (sections.found ?? []).toSorted(byRank),
    }

    const total =
        Object.values(detail).reduce((n, s) => n + s.length, 0)
        + watched.lines.length
        + (unrun ? 1 : 0)
    if (total === 0) return null

    const parts: string[] = []
    const needs = detail.needsYou?.length ?? 0
    if (needs > 0)
        parts.push(
            `${things(needs, 'thing')} need${needs === 1 ? 's' : ''} you`,
        )
    const done = detail.done?.length ?? 0
    if (done > 0) parts.push(`${done} done`)
    const failed = detail.failed?.length ?? 0
    if (failed > 0) parts.push(`${failed} did not work`)
    const found = detail.found?.length ?? 0
    if (parts.length === 0 && found > 0)
        parts.push(`${things(found, 'serious problem')} found`)
    if (parts.length === 0 && watched.lines.length > 0)
        parts.push(`now looking after ${things(watched.lines.length, 'app')}`)
    if (parts.length === 0) parts.push('some checks could not run')

    const heading: Record<string, string> = {
        watched: 'Now looked after',
        worth: 'Worth a look first',
        needsYou: 'Needs you',
        done: 'Done',
        failed: 'Did not work',
        found: 'Also found',
    }
    const all: Record<string, Ranked[]> = {
        watched: watched.lines,
        worth: watched.top,
        ...detail,
    }
    const lines: string[] = []
    const shown: Record<string, Item[]> = {}
    for (const [name, items] of Object.entries(all)) {
        if (items.length === 0) continue
        lines.push(heading[name] as string)
        shown[name] = items.map(({ severity: _s, tier: _t, ...item }) => item)
        for (const item of items.slice(0, MAX_PER_SECTION))
            lines.push(`- ${item.text}${item.link ? ` ${item.link}` : ''}`)
        if (items.length > MAX_PER_SECTION)
            lines.push(
                `  and ${items.length - MAX_PER_SECTION} more${options.baseUrl ? `: ${options.baseUrl}/` : ''}`,
            )
        lines.push('')
    }
    if (unrun) lines.push(unrun)
    return {
        lastEventId,
        message: {
            kind: 'digest',
            title: `${BRAND}: ${parts.join(', ')}`,
            body: lines.join('\n').trimEnd(),
            link: options.baseUrl ? `${options.baseUrl}/` : null,
            priority: 'default',
            sections: shown,
        },
    }
}
