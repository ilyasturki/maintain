import { createHash } from 'node:crypto'
import type { Db } from './db.ts'
import { UserError } from './errors.ts'
import { recordEvent } from './events.ts'
import { IS_PAST, keepRepair } from './past.ts'
import type { Recipe } from './recipe.ts'
import { IS_SENDING, dropSending } from './sending.ts'
import { dropYes } from './yes.ts'
import {
    ACTIVE_STATES,
    type Intent,
    type Actor,
    type FindingState,
    type Fix,
    type Json,
    type Severity,
    type Watcher,
} from './types.ts'

export type RawFinding = {
    kind: string
    subject: string
    severity: Severity
    title: string
    detail: string
    evidence: Json
    fix: Fix
    recipe?: Recipe
    replaces?: { kind: string; subjectSuffix: string }
}

export type Finding = {
    id: string
    appId: string
    watcher: Watcher
    detector: string
    kind: string
    subject: string
    severity: Severity
    title: string
    detail: string
    evidence: Json
    fix: Fix
    state: FindingState
    intent: Intent | null
    recipe: Recipe | null
    firstSeen: string
    lastSeen: string
    resolvedAt: string | null
    attempts: number
    branch: string | null
    prUrl: string | null
    mergedSha: string | null
    hold: boolean
    intentReason: string | null
    mergedAt: string | null
    mergedAlone: boolean
    watch: 'open' | 'green' | 'red' | 'none' | null
    dismissReason: string | null
    dismissUntil: string | null
}

export function waitsForOwner(finding: {
    watcher: Watcher
    kind: string
}): boolean {
    return (
        finding.watcher === 'review'
        || (finding.watcher === 'jobs' && finding.kind === 'agent')
    )
}

export function fingerprint(
    appId: string,
    detector: string,
    kind: string,
    subject: string,
): string {
    return createHash('sha256')
        .update([appId, detector, kind, subject].join('|'))
        .digest('hex')
}

const ANY_BUT_DISMISSED: FindingState[] = [
    'open',
    'queued',
    'fixing',
    'proposed',
    'merged',
    'needs_you',
    'gave_up',
    'reverted',
    'resolved',
]

const NON_FINAL: FindingState[] = [...ACTIVE_STATES]

const TRANSITIONS: Record<FindingState, Set<FindingState>> = {
    open: new Set(['queued', 'needs_you']),
    queued: new Set(['fixing']),
    fixing: new Set(['proposed', 'merged', 'needs_you', 'gave_up', 'open']),
    proposed: new Set(['merged', 'open', 'needs_you']),
    merged: new Set(['reverted', 'needs_you', 'open']),
    reverted: new Set(['open', 'needs_you']),
    needs_you: new Set(['queued', 'open', 'reverted']),
    gave_up: new Set(['open']),
    dismissed: new Set(['open']),
    resolved: new Set(['open']),
}

for (const state of NON_FINAL) TRANSITIONS[state].add('dismissed')
for (const state of ANY_BUT_DISMISSED) {
    if (state !== 'resolved') TRANSITIONS[state].add('resolved')
}

export function canTransition(from: FindingState, to: FindingState): boolean {
    return TRANSITIONS[from].has(to)
}

export class TransitionError extends UserError {}

export type FindingPatch = Partial<
    Pick<
        Finding,
        | 'attempts'
        | 'branch'
        | 'prUrl'
        | 'mergedSha'
        | 'hold'
        | 'mergedAt'
        | 'mergedAlone'
        | 'watch'
    >
>

export type TransitionOptions = {
    actor: Actor
    now: Date
    action?: string
    detail?: Json
    patch?: FindingPatch
    viaFix?: boolean
    reason?: string
    until?: string
}

const ROW = `
    id, app_id AS appId, watcher, detector, kind, subject, severity, title,
    detail, evidence, fix, state, intent, recipe, first_seen AS firstSeen,
    last_seen AS lastSeen, resolved_at AS resolvedAt, attempts, branch,
    pr_url AS prUrl, merged_sha AS mergedSha, hold, intent_reason AS intentReason,
    merged_at AS mergedAt, merged_alone AS mergedAlone, watch,
    dismiss_reason AS dismissReason, dismiss_until AS dismissUntil`

type Row = Omit<Finding, 'evidence' | 'recipe' | 'hold' | 'mergedAlone'> & {
    evidence: string
    recipe: string | null
    hold: number
    mergedAlone: number
}

export function toFinding(row: Row): Finding {
    return {
        ...row,
        hold: row.hold === 1,
        mergedAlone: row.mergedAlone === 1,
        evidence: JSON.parse(row.evidence) as Json,
        recipe: row.recipe === null ? null : (JSON.parse(row.recipe) as Recipe),
    }
}

export function getFinding(db: Db, id: string): Finding | null {
    const row = db
        .query<Row, [string]>(`SELECT ${ROW} FROM findings WHERE id = ?`)
        .get(id)
    return row ? toFinding(row) : null
}

export function resolveFindingId(db: Db, idOrPrefix: string): Finding {
    if (idOrPrefix.length < 4)
        throw new UserError(
            `finding id prefix "${idOrPrefix}" is too short (4 characters at least)`,
        )
    const prefix = idOrPrefix.toLowerCase()
    if (!/^[0-9a-f]+$/.test(prefix))
        throw new UserError(`no finding matches "${idOrPrefix}"`)
    const rows = db
        .query<Row, [string]>(
            `SELECT ${ROW} FROM findings WHERE id LIKE ? || '%' ORDER BY id LIMIT 3`,
        )
        .all(prefix)
    if (rows.length === 0)
        throw new UserError(`no finding matches "${idOrPrefix}"`)
    if (rows.length > 1)
        throw new UserError(
            `"${idOrPrefix}" matches several findings: give more characters`,
        )
    return toFinding(rows[0] as Row)
}

const words = (state: string): string => state.replaceAll('_', ' ')

export function transition(
    db: Db,
    id: string,
    to: FindingState,
    options: TransitionOptions,
): Finding {
    return db.transaction(() => {
        const finding = getFinding(db, id)
        if (!finding) throw new UserError(`no finding ${id}`)
        if (!canTransition(finding.state, to))
            throw new TransitionError(
                finding.state === to ?
                    `this finding is already ${words(to)}`
                :   `this finding is ${words(finding.state)}, so it cannot become ${words(to)}`,
            )
        if (finding.state === 'gave_up' && to === 'open' && !options.viaFix)
            throw new TransitionError(
                'this finding gave up: only `maintain fix <finding>` brings it back',
            )
        const ts = options.now.toISOString()
        const patch = options.patch ?? {}
        if (finding.state === 'needs_you')
            db.query(
                'UPDATE questions SET answered_at = ? WHERE change_id = ? AND answered_at IS NULL',
            ).run(ts, id)
        db.query(
            `UPDATE findings SET
                state = $to,
                intent = NULL,
                intent_reason = NULL,
                resolved_at = $resolvedAt,
                attempts = $attempts,
                branch = $branch,
                pr_url = $prUrl,
                merged_sha = $mergedSha,
                hold = $hold,
                merged_at = $mergedAt,
                merged_alone = $mergedAlone,
                watch = $watch,
                dismiss_reason = $dismissReason,
                dismiss_until = $dismissUntil
             WHERE id = $id`,
        ).run({
            id,
            to,
            dismissReason: to === 'dismissed' ? (options.reason ?? null) : null,
            dismissUntil: to === 'dismissed' ? (options.until ?? null) : null,
            resolvedAt: to === 'resolved' ? ts : null,
            attempts: patch.attempts ?? finding.attempts,
            branch: patch.branch === undefined ? finding.branch : patch.branch,
            prUrl: patch.prUrl === undefined ? finding.prUrl : patch.prUrl,
            mergedSha:
                patch.mergedSha === undefined ?
                    finding.mergedSha
                :   patch.mergedSha,
            hold: (patch.hold ?? finding.hold) ? 1 : 0,
            mergedAt:
                patch.mergedAt === undefined ?
                    finding.mergedAt
                :   patch.mergedAt,
            mergedAlone: (patch.mergedAlone ?? finding.mergedAlone) ? 1 : 0,
            watch: patch.watch === undefined ? finding.watch : patch.watch,
        })
        const goesOn =
            to === 'queued'
            || to === 'fixing'
            || (to === 'open' && ['queued', 'fixing'].includes(finding.state))
        if (!goesOn) {
            dropYes(db, id)
            dropSending(db, id)
        }
        recordEvent(db, {
            ts,
            appId: finding.appId,
            findingId: id,
            actor: options.actor,
            action: options.action ?? to,
            detail: {
                from: finding.state,
                to,
                ...(finding.intent ? { clearedIntent: finding.intent } : {}),
                ...(options.reason ? { reason: options.reason } : {}),
                ...(options.until ? { until: options.until } : {}),
                ...(options.detail as object | undefined),
            },
        })
        return getFinding(db, id) as Finding
    })()
}

const INTENT_FROM: Record<Intent, FindingState[]> = {
    approve: ['proposed'],
    reject: ['proposed'],
    undo: ['merged', 'needs_you'],
    fix: ['open', 'needs_you', 'gave_up'],
}

const FEATURE_INTENT_FROM: Partial<Record<Intent, FindingState[]>> = {
    approve: ['open', 'needs_you', 'gave_up', 'proposed'],
    reject: ['open', 'needs_you', 'gave_up', 'proposed'],
}

export function intentStates(intent: Intent, fix: Fix): FindingState[] {
    return (
        (fix === 'feature' ? FEATURE_INTENT_FROM[intent] : undefined)
        ?? INTENT_FROM[intent]
    )
}

// A needs_you finding can still be online: an unhealthy deploy asks for an undo instead of doing it.
export function mergeStillLive(db: Db, finding: Finding): boolean {
    if (finding.state !== 'needs_you' || finding.mergedSha === null)
        return false
    const last = db
        .query<{ detail: string }, [string]>(
            "SELECT detail FROM events WHERE finding_id = ? AND action IN ('needs_you', 'reverted') ORDER BY id DESC LIMIT 1",
        )
        .get(finding.id)
    return last?.detail.includes('"command":"maintain undo') ?? false
}

export function setIntent(
    db: Db,
    id: string,
    intent: Intent | null,
    options: { actor: Actor; now: Date; reason?: string },
): Finding {
    return db.transaction(() => {
        const finding = getFinding(db, id)
        if (!finding) throw new UserError(`no finding ${id}`)
        const allowed = intent ? intentStates(intent, finding.fix) : []
        const undoable =
            intent !== 'undo'
            || finding.state !== 'needs_you'
            || mergeStillLive(db, finding)
        if (intent && (!allowed.includes(finding.state) || !undoable))
            throw new TransitionError(
                `${intent} applies to a ${allowed.map(words).join(' or ')} finding, this one is ${words(finding.state)}`,
            )
        db.query(
            'UPDATE findings SET intent = ?, intent_reason = ? WHERE id = ?',
        ).run(intent, intent ? (options.reason ?? null) : null, id)
        recordEvent(db, {
            ts: options.now.toISOString(),
            appId: finding.appId,
            findingId: id,
            actor: options.actor,
            action: intent ?? 'intent_cleared',
            detail: {
                intent,
                previous: finding.intent,
                ...(options.reason ? { reason: options.reason } : {}),
            },
        })
        return getFinding(db, id) as Finding
    })()
}

export type Plan = Pick<RawFinding, 'title' | 'detail' | 'evidence'> & {
    recipe?: Recipe | null
}

export function planAnew(db: Db, finding: Finding, raw: Plan): void {
    const { title, detail, evidence, recipe = null } = raw
    Object.assign(finding, { title, detail, evidence, recipe })
    db.query(
        'UPDATE findings SET title = ?, detail = ?, evidence = ?, recipe = ? WHERE id = ?',
    ).run(
        title,
        detail,
        JSON.stringify(evidence),
        recipe && JSON.stringify(recipe),
        finding.id,
    )
}

export function upsertDetected(
    db: Db,
    appId: string,
    watcher: Watcher,
    detector: string,
    raw: RawFinding,
    now: Date,
    behind?: Set<string>,
): { id: string; outcome: 'created' | 'touched' | 'reappeared' } {
    const id = fingerprint(appId, detector, raw.kind, raw.subject)
    const ts = now.toISOString()
    const existing = getFinding(db, id)
    if (!existing) {
        db.query(
            `INSERT INTO findings (id, app_id, watcher, detector, kind, subject, severity, title, detail, evidence, fix, recipe, state, first_seen, last_seen)
             VALUES ($id, $appId, $watcher, $detector, $kind, $subject, $severity, $title, $detail, $evidence, $fix, $recipe, 'open', $ts, $ts)`,
        ).run({
            id,
            appId,
            watcher,
            detector,
            kind: raw.kind,
            subject: raw.subject,
            severity: raw.severity,
            title: raw.title,
            detail: raw.detail,
            evidence: JSON.stringify(raw.evidence),
            fix: raw.fix,
            recipe: raw.recipe ? JSON.stringify(raw.recipe) : null,
            ts,
        })
        recordEvent(db, {
            ts,
            appId,
            findingId: id,
            actor: 'watcher',
            action: 'detected',
            detail: { detector, severity: raw.severity },
        })
        return { id, outcome: 'created' }
    }
    const lapsed =
        existing.state === 'dismissed'
        && existing.dismissUntil !== null
        && Date.parse(existing.dismissUntil) <= now.getTime()
    const again = existing.state === 'merged' && behind?.has(id)
    const returns = existing.state === 'resolved' || lapsed || again
    // A repair that was made does not count as a try against the next one; an undone one stays held.
    const repaired = returns && existing.mergedSha !== null && !existing.hold
    if (repaired) keepRepair(db, id)
    // The owner reads what was made: it keeps its name until they answer. A bot's pull request is what it says online.
    if (existing.state === 'proposed' && existing.fix !== 'merge-pr') {
        db.query(
            'UPDATE findings SET severity = ?, last_seen = ? WHERE id = ?',
        ).run(raw.severity, ts, id)
        return { id, outcome: 'touched' }
    }
    db.query(
        `UPDATE findings SET severity = $severity, title = $title, detail = $detail,
            evidence = $evidence, fix = $fix, recipe = $recipe, last_seen = $ts WHERE id = $id`,
    ).run({
        id,
        severity: raw.severity,
        title: raw.title,
        detail: raw.detail,
        evidence: JSON.stringify(raw.evidence),
        fix: raw.fix,
        recipe: raw.recipe ? JSON.stringify(raw.recipe) : null,
        ts,
    })
    const change = memberChange(existing.evidence, raw.evidence)
    if (change)
        recordEvent(db, {
            ts,
            appId,
            findingId: id,
            actor: 'watcher',
            action: 'members_changed',
            detail: change,
        })
    const replanned =
        existing.state === 'gave_up'
        && (watcher === 'deps' || watcher === 'security')
        && raw.recipe !== undefined
        && raw.recipe !== null
        && !Bun.deepEquals(raw.recipe, existing.recipe)
    if (replanned) {
        db.query(
            'UPDATE changes SET failure = NULL, failure_next = NULL WHERE id = ?',
        ).run(id)
        transition(db, id, 'open', {
            actor: 'watcher',
            now,
            action: 'replanned',
            viaFix: true,
            patch: { attempts: 0 },
        })
        return { id, outcome: 'touched' }
    }
    if (returns) {
        db.query('UPDATE changes SET why = NULL WHERE id = ?').run(id)
        transition(db, id, 'open', {
            actor: 'watcher',
            now,
            action: 'reappeared',
            ...(repaired ?
                {
                    patch: {
                        attempts: 0,
                        branch: null,
                        prUrl: null,
                        mergedSha: null,
                        mergedAt: null,
                        mergedAlone: false,
                        watch: null,
                    },
                }
            :   {}),
        })
        return { id, outcome: 'reappeared' }
    }
    return { id, outcome: 'touched' }
}

export const UNDO_WINDOW_MS = 7 * 24 * 60 * 60 * 1000

function members(evidence: Json): string[] | null {
    const list = (evidence as { members?: unknown } | null)?.members
    return Array.isArray(list) ? list.map(String) : null
}

function memberChange(before: Json, after: Json): Json | null {
    const [old, now] = [members(before), members(after)]
    if (!old || !now) return null
    const entered = now.filter((m) => !old.includes(m)).toSorted()
    const left = old.filter((m) => !now.includes(m)).toSorted()
    if (entered.length === 0 && left.length === 0) return null
    const parts = [
        entered.length > 0 ? `now also lists ${entered.join(', ')}` : null,
        left.length > 0 ? `no longer lists ${left.join(', ')}` : null,
    ].filter((part) => part !== null)
    return { text: parts.join('; '), entered, left }
}

export function resolveSuperseded(
    db: Db,
    appId: string,
    detector: string,
    rule: { kind: string; subjectSuffix: string },
    groupId: string,
    groupTitle: string,
    now: Date,
): number {
    const rows = db
        .query<{ id: string; subject: string }, [string, string, string]>(
            `SELECT id, subject FROM findings
             WHERE app_id = ? AND detector = ? AND kind = ?
               AND state NOT IN ('dismissed', 'resolved', 'fixing') AND intent IS NULL
             ORDER BY id`,
        )
        .all(appId, detector, rule.kind)
        .filter(
            (row) =>
                row.id !== groupId && row.subject.endsWith(rule.subjectSuffix),
        )
    for (const { id } of rows)
        transition(db, id, 'resolved', {
            actor: 'watcher',
            now,
            action: 'grouped',
            detail: {
                groupedInto: groupId,
                reason: `now part of the group finding "${groupTitle}"`,
            },
        })
    return rows.length
}

export function resolveMissing(
    db: Db,
    appId: string,
    detector: string,
    seen: Set<string>,
    now: Date,
): number {
    const keepSince = new Date(now.getTime() - UNDO_WINDOW_MS).toISOString()
    const rows = db
        .query<{ id: string }, [string, string, string]>(
            `SELECT id FROM findings
             WHERE app_id = ? AND detector = ? AND state NOT IN ('dismissed', 'resolved', 'fixing') AND intent IS NULL
               AND NOT (${IS_PAST} AND state != 'merged') AND NOT ${IS_SENDING}
               AND NOT (state = 'merged' AND (watch = 'open' OR merged_at >= ?))
             ORDER BY id`,
        )
        .all(appId, detector, keepSince)
    let resolved = 0
    for (const { id } of rows) {
        if (seen.has(id)) continue
        transition(db, id, 'resolved', { actor: 'watcher', now })
        resolved++
    }
    return resolved
}

export function patchFinding(
    db: Db,
    id: string,
    patch: FindingPatch,
    options: { actor: Actor; now: Date; action: string; detail?: Json },
): Finding {
    return db.transaction(() => {
        const finding = getFinding(db, id)
        if (!finding) throw new UserError(`no finding ${id}`)
        db.query(
            'UPDATE findings SET watch = $watch, hold = $hold WHERE id = $id',
        ).run({
            id,
            watch: patch.watch === undefined ? finding.watch : patch.watch,
            hold: (patch.hold ?? finding.hold) ? 1 : 0,
        })
        recordEvent(db, {
            ts: options.now.toISOString(),
            appId: finding.appId,
            findingId: id,
            actor: options.actor,
            action: options.action,
            detail: options.detail ?? null,
        })
        return getFinding(db, id) as Finding
    })()
}
