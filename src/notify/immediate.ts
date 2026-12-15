import type { Db } from '../core/db.ts'
import { type Finding, getFinding } from '../core/finding.ts'
import type { Tier } from '../core/types.ts'
import { type Json } from '../core/types.ts'
import { immediateReason } from './digest.ts'
import { enqueue } from './outbox.ts'
import { findingLink, proofLine } from './text.ts'
import type { Message } from './types.ts'

const FRESH_MS = 24 * 3_600_000

type EventRow = {
    id: number
    ts: string
    findingId: string | null
    action: string
    detail: string
}

function immediateMessage(
    db: Db,
    finding: Finding,
    reason: string,
    detail: Json,
    baseUrl: string | null,
): Message {
    const said = (detail as { reason?: string } | null)?.reason
    const signal = {
        critical: ['new critical finding', finding.title],
        needs_you: ['needs you', finding.title],
        reverted: ['a merged fix was reverted', finding.title],
    }[reason] as [string, string]
    return {
        kind: 'immediate',
        title: `${finding.appId}: ${signal[0]}`,
        body: `${signal[1]}\n${said ?? proofLine(db, finding)}`,
        link: findingLink(baseUrl, finding.id),
        priority: 'high',
        sections: {},
    }
}

const PROD_ACTIONS = new Set(['detected', 'reappeared', 'resolved'])

function sinceOf(finding: Finding): string | null {
    const since = (finding.evidence as { since?: unknown } | null)?.since
    return typeof since === 'string' ? since : null
}

function prodMessage(
    db: Db,
    event: EventRow,
    finding: Finding,
    baseUrl: string | null,
): { message: Message; reason: string } | null {
    const since = sinceOf(finding)
    if (!since) return null
    const link = findingLink(baseUrl, finding.id)
    if (event.action !== 'resolved')
        return {
            reason: `down:${since}`,
            message: {
                kind: 'immediate',
                title: `${finding.appId} is down`,
                body: `${finding.title}\n${finding.detail}`,
                link,
                priority: 'high',
                sections: {},
            },
        }
    const pushed = db
        .query(
            'SELECT 1 FROM notifications WHERE finding_id = ? AND reason = ?',
        )
        .get(finding.id, `down:${since}`)
    if (!pushed) return null
    const minutes = Math.max(
        1,
        Math.round((Date.parse(event.ts) - Date.parse(since)) / 60_000),
    )
    return {
        reason: `up:${since}`,
        message: {
            kind: 'immediate',
            title: `${finding.appId} is back, down ${minutes} minute${minutes === 1 ? '' : 's'}`,
            body: 'It answers again.',
            link,
            priority: 'high',
            sections: {},
        },
    }
}

export function queueImmediate(
    db: Db,
    options: {
        cursor: number
        now: Date
        baseUrl: string | null
        tierOf(appId: string): Tier
    },
): { queued: number; lastEventId: number } {
    const events = db
        .query<EventRow, [number]>(
            `SELECT id, ts, finding_id AS findingId, action, detail
             FROM events WHERE id > ? AND finding_id IS NOT NULL ORDER BY id`,
        )
        .all(options.cursor)
    let queued = 0
    for (const event of events) {
        if (options.now.getTime() - Date.parse(event.ts) > FRESH_MS) continue
        const detail = JSON.parse(event.detail) as Json
        if (event.findingId && PROD_ACTIONS.has(event.action)) {
            const subject = getFinding(db, event.findingId)
            if (subject?.detector === 'prod/down') {
                if (options.tierOf(subject.appId) !== 'prod') continue
                const prod = prodMessage(db, event, subject, options.baseUrl)
                if (
                    prod
                    && enqueue(db, prod.message, options.now, {
                        findingId: subject.id,
                        reason: prod.reason,
                    }) !== null
                )
                    queued++
                continue
            }
        }
        const reason = immediateReason(event.action, detail)
        if (!reason || !event.findingId) continue
        const finding = getFinding(db, event.findingId)
        if (!finding) continue
        if (reason === 'needs_you' && options.tierOf(finding.appId) !== 'prod')
            continue
        const message = immediateMessage(
            db,
            finding,
            reason,
            detail,
            options.baseUrl,
        )
        if (
            enqueue(db, message, options.now, {
                findingId: finding.id,
                reason,
            }) !== null
        )
            queued++
    }
    return { queued, lastEventId: events.at(-1)?.id ?? options.cursor }
}
