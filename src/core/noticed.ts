import { randomUUID } from 'node:crypto'
import { patchChange, recordState } from './changes.ts'
import type { Db } from './db.ts'
import { recordEvent } from './events.ts'
import { type Finding, fingerprint } from './finding.ts'

export const NOTICED_DETECTOR = 'review/noticed'
const MOST = 2
const LONGEST = 200
const SAME = 0.6

export const isNoticed = (finding: Pick<Finding, 'detector'>): boolean =>
    finding.detector === NOTICED_DETECTOR

const words = (text: string): Set<string> =>
    new Set(text.toLowerCase().match(/[\p{L}\p{N}]+/gu))

function isSame(a: string, b: string): boolean {
    const [left, right] = [words(a), words(b)]
    const shared = [...left].filter((word) => right.has(word)).length
    return shared > 0 && shared / (left.size + right.size - shared) >= SAME
}

// What the user would hear twice: seen before and not repaired since, or refused.
export const knownTrouble = (db: Db, appId: string): string[] =>
    db
        .query<{ title: string }, [string]>(
            `SELECT title FROM findings WHERE app_id = ? AND watcher = 'review'
               AND fix != 'feature' AND state NOT IN ('merged', 'resolved')
             ORDER BY last_seen DESC LIMIT 40`,
        )
        .all(appId)
        .map((row) => row.title)

export function keepNoticed(
    db: Db,
    from: Pick<Finding, 'id' | 'appId'>,
    during: string,
    seen: string[],
    now: Date,
): void {
    const kept =
        db
            .query<{ n: number }, [string, string]>(
                `SELECT COUNT(*) AS n FROM findings
                 WHERE detector = ? AND json_extract(evidence, '$.from') = ?`,
            )
            .get(NOTICED_DETECTOR, from.id)?.n ?? 0
    const known = [...knownTrouble(db, from.appId), during]
    const ts = now.toISOString()
    let left = MOST - kept
    for (const said of seen) {
        const title = said.replace(/\s+/g, ' ').trim().replace(/\.$/, '')
        if (left <= 0) return
        if (!title || title.length > LONGEST) continue
        if (known.some((other) => isSame(other, title))) continue
        known.push(title)
        left--
        const subject = randomUUID()
        const id = fingerprint(from.appId, NOTICED_DETECTOR, 'noticed', subject)
        db.transaction(() => {
            db.query(
                `INSERT INTO findings (id, app_id, watcher, detector, kind, subject, severity, title, detail, evidence, fix, state, first_seen, last_seen)
                 VALUES ($id, $appId, 'review', $detector, 'noticed', $subject, 'medium', $title, $title, $evidence, 'agent', 'open', $ts, $ts)`,
            ).run({
                id,
                appId: from.appId,
                detector: NOTICED_DETECTOR,
                subject,
                title,
                evidence: JSON.stringify({ from: from.id }),
                ts,
            })
            patchChange(db, id, { why: `Seen while doing “${during}”.` })
            recordEvent(db, {
                ts,
                appId: from.appId,
                findingId: id,
                actor: 'agent',
                action: 'noticed',
                detail: { from: from.id },
            })
            recordState(db, id, now)
        })()
    }
}
