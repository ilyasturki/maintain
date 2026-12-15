import type { Db } from '../core/db.ts'
import { fingerprint } from '../core/finding.ts'
import { OVERLAP_THRESHOLD, overlap, subjectOf } from './identity.ts'
import {
    FINDING_KIND,
    type Drops,
    type ReviewItem,
    type ReviewKind,
} from './types.ts'

export type Candidate = { item: ReviewItem; id: string; reopen: boolean }

type Existing = {
    id: string
    state: string
    until: string | null
    evidence: string
}

export function detectorOf(kind: ReviewKind): string {
    return `review/${kind}`
}

export function findingIdOf(
    appId: string,
    kind: ReviewKind,
    item: ReviewItem,
): string {
    return fingerprint(
        appId,
        detectorOf(kind),
        FINDING_KIND[kind],
        subjectOf(item.file, item.quote),
    )
}

export function dedupe(
    db: Db,
    appId: string,
    kind: ReviewKind,
    items: ReviewItem[],
    now: Date,
    drops: Drops,
): Candidate[] {
    const rows = db
        .query<Existing, [string, string]>(
            `SELECT id, state, dismiss_until AS until, evidence FROM findings
             WHERE app_id = ? AND detector = ?`,
        )
        .all(appId, detectorOf(kind))
    const byId = new Map(rows.map((row) => [row.id, row]))
    const live = (row: Existing): boolean =>
        row.state === 'dismissed'
        && (!row.until || Date.parse(row.until) > now.getTime())
    const settled = rows.filter(live).flatMap((row) => {
        try {
            const e = JSON.parse(row.evidence) as {
                file?: string
                quote?: string
            } | null
            return e?.file && e.quote ? [{ file: e.file, quote: e.quote }] : []
        } catch {
            return []
        }
    })
    const drop = (reason: 'settled' | 'known' | 'repeat'): void => {
        drops[reason] = (drops[reason] ?? 0) + 1
    }
    const seen = new Set<string>()
    const out: Candidate[] = []
    for (const item of items) {
        const id = findingIdOf(appId, kind, item)
        if (seen.has(id)) {
            drop('repeat')
            continue
        }
        seen.add(id)
        const existing = byId.get(id)
        if (existing) {
            if (live(existing)) drop('settled')
            else if (existing.state === 'dismissed')
                out.push({ item, id, reopen: true })
            else drop('known')
            continue
        }
        if (
            settled.some(
                (s) =>
                    s.file === item.file
                    && overlap(s.quote, item.quote) >= OVERLAP_THRESHOLD,
            )
        ) {
            drop('settled')
            continue
        }
        out.push({ item, id, reopen: false })
    }
    return out
}
