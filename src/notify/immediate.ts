import type { Db } from '../core/db.ts'
import { type Finding, getFinding } from '../core/finding.ts'
import type { Tier } from '../core/types.ts'
import { type Json } from '../core/types.ts'
import { immediateReason } from './digest.ts'
import { enqueue } from './outbox.ts'
import {
    appLink,
    findingLink,
    foundSentence,
    needsSentence,
    undoneSentence,
} from './text.ts'
import type { Message } from './types.ts'

const FRESH_MS = 24 * 3_600_000
const LISTED = 5

type EventRow = {
    id: number
    ts: string
    appId: string | null
    findingId: string | null
    action: string
    detail: string
}

const WORDS: Record<
    string,
    {
        one: string
        many: (n: number) => string
        said: (db: Db, finding: Finding) => string
    }
> = {
    critical: {
        one: 'a serious problem was found',
        many: (n) => `${n} serious problems were found`,
        said: (_db, finding) => foundSentence(finding),
    },
    needs_you: {
        one: 'needs you',
        many: (n) => `${n} things need you`,
        said: needsSentence,
    },
    ready: {
        one: 'a change is ready',
        many: (n) => `${n} changes are ready`,
        said: needsSentence,
    },
    reverted: {
        one: 'a change was undone',
        many: (n) => `${n} changes were undone`,
        said: undoneSentence,
    },
}

function immediateMessage(
    db: Db,
    appId: string,
    reason: string,
    members: Finding[],
    baseUrl: string | null,
): Message {
    const words = WORDS[reason] as (typeof WORDS)[string]
    const [first] = members as [Finding]
    const lines = members.slice(0, LISTED).map((m) => words.said(db, m))
    if (members.length > LISTED)
        lines.push(`And ${members.length - LISTED} more.`)
    const alone = members.length === 1
    return {
        kind: 'immediate',
        title: `${appId}: ${alone ? words.one : words.many(members.length)}`,
        body: lines.join('\n'),
        link: alone ? findingLink(baseUrl, first.id) : appLink(baseUrl, appId),
        priority: 'high',
        sections: {},
        members: members.length,
    }
}

const PROD_ACTIONS = new Set(['detected', 'reappeared', 'resolved'])

const hasJob = (db: Db, appId: string): boolean =>
    db.query('SELECT 1 FROM apps WHERE id = ? AND focus IS NOT NULL').get(appId)
    !== null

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
                body: 'Your site does not answer.',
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
        // Watched from the address the page knows: its owner hears it is down.
        watchedFromPage?(appId: string): boolean
        baselineOf?(appId: string | null): number
    },
): { queued: number; lastEventId: number } {
    const baselineOf = options.baselineOf ?? (() => 0)
    const events = db
        .query<EventRow, [number]>(
            `SELECT id, ts, app_id AS appId, finding_id AS findingId, action, detail
             FROM events WHERE id > ? AND finding_id IS NOT NULL ORDER BY id`,
        )
        .all(options.cursor)
    const groups = new Map<string, Finding[]>()
    let queued = 0
    for (const event of events) {
        if (event.id <= baselineOf(event.appId)) continue
        if (options.now.getTime() - Date.parse(event.ts) > FRESH_MS) continue
        const detail = JSON.parse(event.detail) as Json
        if (event.findingId && PROD_ACTIONS.has(event.action)) {
            const subject = getFinding(db, event.findingId)
            if (subject?.detector === 'prod/down') {
                if (
                    options.tierOf(subject.appId) !== 'prod'
                    && !options.watchedFromPage?.(subject.appId)
                )
                    continue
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
        if (
            reason === 'needs_you'
            && options.tierOf(finding.appId) !== 'prod'
            && !hasJob(db, finding.appId)
        )
            continue
        if (
            reason === 'ready'
            && (finding.state !== 'proposed' || !hasJob(db, finding.appId))
        )
            continue
        const claimed = db
            .query('SELECT 1 FROM pushed WHERE finding_id = ? AND reason = ?')
            .get(finding.id, reason)
        if (claimed) continue
        const key = `${finding.appId}\u0000${reason}`
        const members = groups.get(key) ?? []
        if (members.some((m) => m.id === finding.id)) continue
        members.push(finding)
        groups.set(key, members)
    }
    for (const [key, members] of groups) {
        const [appId, reason] = key.split('\u0000') as [string, string]
        const [first] = members as [Finding]
        const message = immediateMessage(
            db,
            appId,
            reason,
            members,
            options.baseUrl,
        )
        const id = enqueue(db, message, options.now, {
            findingId: first.id,
            reason,
        })
        if (id === null) continue
        for (const m of members)
            db.query(
                'INSERT OR IGNORE INTO pushed (finding_id, reason) VALUES (?, ?)',
            ).run(m.id, reason)
        queued++
    }
    return { queued, lastEventId: events.at(-1)?.id ?? options.cursor }
}
