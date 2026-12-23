import type { Db } from './db.ts'
import { fingerprint, getFinding } from './finding.ts'

// A finding is one problem, however often it comes back. What once repaired it and went online is kept as a finding of its own, under the subject it had and this mark.
export const PAST = '#online:'

export const IS_PAST = `instr(subject, '${PAST}') > 0`

export function liveIdOf(finding: {
    id: string
    appId: string
    detector: string
    kind: string
    subject: string
}): string {
    const at = finding.subject.lastIndexOf(PAST)
    return at < 0 ?
            finding.id
        :   fingerprint(
                finding.appId,
                finding.detector,
                finding.kind,
                finding.subject.slice(0, at),
            )
}

const COPIED =
    'app_id, watcher, detector, kind, severity, title, detail, evidence, fix, recipe, first_seen, last_seen, resolved_at'

type Online = {
    sha: string
    at: string
    // The last try that belongs to it, null when they all do.
    attempt: number | null
    // Only what is told of the finding today is known of a repair whose own words were overwritten.
    words: 'kept' | { what: string | null }
}

function keep(db: Db, id: string, online: Online): void {
    const finding = getFinding(db, id)
    if (!finding) return
    const subject = `${finding.subject}${PAST}${online.sha}`
    const past = fingerprint(
        finding.appId,
        finding.detector,
        finding.kind,
        subject,
    )
    if (getFinding(db, past)) return
    const kept = online.words === 'kept'
    db.query(
        `INSERT INTO findings (id, subject, state, ${COPIED}, attempts, branch, pr_url, merged_sha, merged_at, merged_alone, watch)
         SELECT $past, $subject, ${kept ? 'state' : "'merged'"}, ${COPIED}, attempts,
            ${kept ? 'branch, pr_url' : 'NULL, NULL'}, $sha, $at, merged_alone, ${kept ? 'watch' : "'none'"}
         FROM findings WHERE id = $id`,
    ).run({ id, past, subject, sha: online.sha, at: online.at })
    if (online.words === 'kept')
        db.query(
            `INSERT INTO changes (id, asked, what, why, accepted_at, step, step_started_at, before_picture, after_picture, delivery, delivery_at, delivery_note)
             SELECT ?, asked, what, why, accepted_at, step, step_started_at, before_picture, after_picture, delivery, delivery_at, delivery_note
             FROM changes WHERE id = ?`,
        ).run(past, id)
    else
        db.query('INSERT INTO changes (id, what) VALUES (?, ?)').run(
            past,
            online.words.what,
        )
    const last = online.attempt ?? Number.MAX_SAFE_INTEGER
    const until = db
        .query<{ at: string | null }, [string, number]>(
            'SELECT MAX(finished_at) AS at FROM attempts WHERE finding_id = ? AND n <= ?',
        )
        .get(id, last)?.at
    db.query(
        'UPDATE attempts SET finding_id = ? WHERE finding_id = ? AND n <= ?',
    ).run(past, id, last)
    db.query(
        'UPDATE agent_runs SET change_id = ? WHERE change_id = ? AND started_at <= ?',
    ).run(past, id, until ?? online.at)
    db.query(
        'UPDATE questions SET change_id = ? WHERE change_id = ? AND asked_at <= ?',
    ).run(past, id, until ?? online.at)
}

// The problem is back: the repair that went online stays, and the next one starts afresh.
export function keepRepair(db: Db, id: string): void {
    const finding = getFinding(db, id)
    if (!finding?.mergedSha) return
    keep(db, id, {
        sha: finding.mergedSha,
        at: finding.mergedAt ?? finding.lastSeen,
        attempt: null,
        words: 'kept',
    })
    db.query(
        `UPDATE changes SET what = NULL, why = NULL, step = NULL, step_started_at = NULL,
            before_picture = NULL, after_picture = NULL, failure = NULL, failure_next = NULL,
            delivery = NULL, delivery_at = NULL, delivery_note = NULL WHERE id = ?`,
    ).run(id)
}

const triesBy = (db: Db, id: string, at: string): number =>
    db
        .query<{ n: number }, [string, string]>(
            'SELECT COALESCE(MAX(n), 0) AS n FROM attempts WHERE finding_id = ? AND started_at <= ?',
        )
        .get(id, at)?.n ?? 0

type Told = { id: string; ts: string; action: string; detail: string }

// Earlier versions wrote each repair over the one before; the record still tells when each went online.
export function restoreRepairs(db: Db): number {
    const told = db
        .query<Told, []>(
            `SELECT e.finding_id AS id, e.ts, e.action, e.detail FROM events e
             JOIN findings f ON f.id = e.finding_id
             WHERE e.action IN ('merged', 'merged_alone', 'reappeared', 'reverted', 'reverted_by_watch')
               AND e.finding_id IN (SELECT finding_id FROM events WHERE action = 'reappeared')
               AND instr(f.subject, '${PAST}') = 0
             ORDER BY e.finding_id, e.id`,
        )
        .all()
    let restored = 0
    db.transaction(() => {
        let id = ''
        let last = null as { sha: string | null; at: string } | null
        for (const row of told) {
            if (row.id !== id) [id, last] = [row.id, null]
            const detail = JSON.parse(row.detail) as {
                sha?: string
            } | null
            if (row.action === 'merged' || row.action === 'merged_alone')
                last = {
                    sha: detail?.sha ?? last?.sha ?? null,
                    at: row.ts,
                }
            else {
                if (row.action === 'reappeared' && last?.sha) {
                    const { sha, at } = last
                    const finding = getFinding(db, id)
                    const known = db
                        .query('SELECT 1 FROM findings WHERE merged_sha = ?')
                        .get(sha)
                    if (finding && !known) {
                        keep(db, id, {
                            sha,
                            at,
                            attempt: triesBy(db, id, at),
                            words: {
                                what:
                                    finding.subject === 'small' ?
                                        'Update some building blocks'
                                    :   null,
                            },
                        })
                        restored++
                    }
                }
                last = null
            }
        }
    })()
    return restored
}
