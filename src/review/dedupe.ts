import type { Db } from '../core/db.ts'
import { NOTICED_DETECTOR } from '../core/noticed.ts'
import { IS_PAST } from '../core/past.ts'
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
    title: string
}

type Place = { file: string; quote: string }

const placed = (rows: Existing[]): Place[] =>
    rows.flatMap((row) => {
        try {
            const e = JSON.parse(row.evidence) as Partial<Place> | null
            return e?.file && e.quote ? [{ file: e.file, quote: e.quote }] : []
        } catch {
            return []
        }
    })

const samePlace = (places: Place[], item: ReviewItem): boolean =>
    places.some(
        (p) =>
            p.file === item.file
            && overlap(p.quote, item.quote) >= OVERLAP_THRESHOLD,
    )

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
    behind?: Set<string>,
): Candidate[] {
    // A bug another review already reported or the owner refused is not new.
    const rows = db
        .query<Existing, [string, string]>(
            `SELECT id, state, dismiss_until AS until, evidence, title FROM findings
             WHERE app_id = ? AND detector LIKE ? AND detector != '${NOTICED_DETECTOR}' AND NOT ${IS_PAST}`,
        )
        .all(appId, kind === 'bugs' ? 'review/%' : detectorOf(kind))
    const byId = new Map(rows.map((row) => [row.id, row]))
    const live = (row: Existing): boolean =>
        row.state === 'dismissed'
        && (!row.until || Date.parse(row.until) > now.getTime())
    const refused = rows.filter(live)
    const known = kind === 'bugs' ? rows.filter((row) => !live(row)) : []
    const settled = placed(refused)
    const reported = placed(known)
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
            else if (behind?.has(id)) out.push({ item, id, reopen: false })
            else drop('known')
            continue
        }
        if (
            samePlace(settled, item)
            || (kind === 'ideas'
                && refused.some(
                    (row) =>
                        overlap(
                            row.title.toLowerCase(),
                            item.title.toLowerCase(),
                        ) >= OVERLAP_THRESHOLD,
                ))
        ) {
            drop('settled')
            continue
        }
        if (samePlace(reported, item)) {
            drop('known')
            continue
        }
        out.push({ item, id, reopen: false })
    }
    return out
}
