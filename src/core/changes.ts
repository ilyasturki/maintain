import { randomUUID } from 'node:crypto'
import { listAttempts } from './attempts.ts'
import type { Db } from './db.ts'
import { UserError } from './errors.ts'
import { recordEvent } from './events.ts'
import {
    type Finding,
    TransitionError,
    fingerprint,
    getFinding,
    mergeStillLive,
    setIntent,
    transition,
} from './finding.ts'
import { recordRunEvent } from './live.ts'
import { getMeta, setMeta } from './meta.ts'
import type { ChangeState, StepName } from './types.ts'
import { hasYes } from './yes.ts'

export type ChangeRow = {
    id: string
    asked: string | null
    what: string | null
    why: string | null
    acceptedAt: string | null
    unblockedAt: string | null
    refusedAt: string | null
    undoneAt: string | null
    step: StepName | null
    stepStartedAt: string | null
    beforePicture: string | null
    afterPicture: string | null
    failure: string | null
    failureNext: string | null
    retryAt: string | null
    delivery: 'sent' | 'live' | 'saved' | 'failed' | null
    deliveryAt: string | null
    deliveryNote: string | null
    resume: string | null
}

const COLUMNS: Record<keyof Omit<ChangeRow, 'id'>, string> = {
    asked: 'asked',
    what: 'what',
    why: 'why',
    acceptedAt: 'accepted_at',
    unblockedAt: 'unblocked_at',
    refusedAt: 'refused_at',
    undoneAt: 'undone_at',
    step: 'step',
    stepStartedAt: 'step_started_at',
    beforePicture: 'before_picture',
    afterPicture: 'after_picture',
    failure: 'failure',
    failureNext: 'failure_next',
    retryAt: 'retry_at',
    delivery: 'delivery',
    deliveryAt: 'delivery_at',
    deliveryNote: 'delivery_note',
    resume: 'resume',
}

const ROW = `id, ${Object.entries(COLUMNS)
    .map(([key, column]) => `${column} AS ${key}`)
    .join(', ')}`

const EMPTY = Object.fromEntries(
    Object.keys(COLUMNS).map((key) => [key, null]),
) as unknown as Omit<ChangeRow, 'id'>

export function getChange(db: Db, id: string): ChangeRow {
    return (
        db
            .query<ChangeRow, [string]>(
                `SELECT ${ROW} FROM changes WHERE id = ?`,
            )
            .get(id) ?? { id, ...EMPTY }
    )
}

export function patchChange(
    db: Db,
    id: string,
    patch: Partial<Omit<ChangeRow, 'id'>>,
): void {
    const keys = Object.keys(patch) as (keyof typeof COLUMNS)[]
    if (keys.length === 0) return
    const columns = keys.map((key) => COLUMNS[key])
    db.query(
        `INSERT INTO changes (id, ${columns.join(', ')}) VALUES (?, ${columns.map(() => '?').join(', ')})
         ON CONFLICT (id) DO UPDATE SET ${columns.map((c) => `${c} = excluded.${c}`).join(', ')}`,
    ).run(id, ...keys.map((key) => patch[key] ?? null))
}

const STEP_SENTENCE: Record<StepName, string> = {
    understanding: 'Understanding what to change',
    changing: 'Making the change',
    checking: 'Checking that it really works',
    waiting: 'Waiting for you',
    online: 'Online',
}

export function setStep(
    db: Db,
    finding: Pick<Finding, 'id' | 'appId'>,
    step: StepName | null,
    now: Date,
): void {
    if (getChange(db, finding.id).step === step) return
    const ts = now.toISOString()
    db.transaction(() => {
        patchChange(db, finding.id, {
            step,
            stepStartedAt: step ? ts : null,
        })
        if (step)
            recordRunEvent(db, {
                ts,
                appId: finding.appId,
                changeId: finding.id,
                kind: 'step',
                sentence: STEP_SENTENCE[step],
                step,
            })
    })()
}

export function changeState(db: Db, finding: Finding): ChangeState {
    if (finding.intent === 'undo') return 'undoing'
    if (finding.intent === 'reject') return 'refused'
    if (
        (finding.intent === 'fix'
            || ['queued', 'fixing'].includes(finding.state))
        && hasYes(db, finding.id)
    )
        return 'going-online'
    if (finding.intent === 'fix') return 'planned'
    switch (finding.state) {
        case 'open':
            if (finding.hold)
                return getChange(db, finding.id).undoneAt ? 'undone' : 'refused'
            return (
                    finding.attempts > 0
                        && listAttempts(db, finding.id).findLast(
                            (a) => a.outcome !== 'parked',
                        )?.outcome !== 'question'
                ) ?
                    'failed'
                :   'planned'
        case 'queued':
        case 'fixing':
            return 'working'
        case 'proposed':
            return finding.intent === 'approve' ? 'going-online' : 'ready'
        case 'merged':
            return 'online'
        case 'reverted':
            return 'undone'
        case 'needs_you':
            if (openQuestion(db, finding.id)) return 'question'
            return finding.hold && !mergeStillLive(db, finding) ?
                    'undone'
                :   'failed'
        case 'gave_up':
            return 'tried'
        case 'dismissed':
            return 'refused'
        case 'resolved':
            return 'online'
    }
}

// The owner said no while it was being made: the work ends at its next step.
export const isStopping = (db: Db, id: string): boolean =>
    getChange(db, id).refusedAt !== null
    && getFinding(db, id)?.state === 'fixing'

type Dismissal = { reason?: string; until?: string }

const dismissalKey = (id: string): string => `dismissal:${id}`

export function stopWork(
    db: Db,
    id: string,
    now: Date,
    dismissal: Dismissal = {},
): void {
    db.transaction(() => {
        setMeta(db, dismissalKey(id), JSON.stringify(dismissal))
        patchChange(db, id, { refusedAt: now.toISOString() })
    })()
}

export function forgetStop(db: Db, id: string): void {
    setMeta(db, dismissalKey(id), null)
    patchChange(db, id, { refusedAt: null })
}

export function settleStop(db: Db, id: string, now: Date): void {
    if (getChange(db, id).refusedAt === null) return
    const finding = getFinding(db, id)
    if (!finding) return
    const { reason, until } = JSON.parse(
        getMeta(db, dismissalKey(id)) ?? '{}',
    ) as Dismissal
    setMeta(db, dismissalKey(id), null)
    if (finding.state === 'proposed')
        setIntent(db, id, 'reject', { actor: 'user', now, reason })
    else if (['open', 'needs_you', 'gave_up'].includes(finding.state)) {
        if (finding.intent) setIntent(db, id, null, { actor: 'user', now })
        transition(db, id, 'dismissed', { actor: 'user', now, reason, until })
        patchChange(db, id, { failure: null, failureNext: null })
    } else return
    recordState(db, id, now)
}

const STATE_SENTENCE: Record<ChangeState, string> = {
    planned: 'Waiting for its turn',
    working: 'Working on it',
    question: 'Waiting for your answer',
    ready: 'Ready, waiting for you',
    'going-online': 'Going online',
    online: 'Online',
    undoing: 'Being undone',
    failed: 'It did not work',
    undone: 'Undone',
    refused: 'You said no',
    tried: 'Tried, and stopped there',
}

export function recordState(db: Db, id: string, now: Date): void {
    const finding = getFinding(db, id)
    if (!finding) return
    const state = changeState(db, finding)
    const step =
        state === 'online' ? 'online'
        : state === 'ready' || state === 'question' ? 'waiting'
        : null
    if (!['going-online', 'undoing', 'working'].includes(state))
        setStep(db, finding, step, now)
    recordRunEvent(db, {
        ts: now.toISOString(),
        appId: finding.appId,
        changeId: id,
        kind: 'state',
        sentence: STATE_SENTENCE[state],
        state,
    })
}

export const REQUEST_DETECTOR = 'user/request'
const MAX_REQUEST = 4000

export function createRequest(
    db: Db,
    appId: string,
    text: string,
    now: Date,
    about?: string,
): string {
    const asked = text.trim()
    if (!asked) throw new TransitionError('Write what you would like first')
    if (asked.length > MAX_REQUEST)
        throw new TransitionError(
            `Keep it under ${MAX_REQUEST} characters, or ask for one thing at a time`,
        )
    const subject = randomUUID()
    const id = fingerprint(appId, REQUEST_DETECTOR, 'request', subject)
    const ts = now.toISOString()
    const line = asked.replace(/\s+/g, ' ')
    // The work reads `about` after the request, the title does not.
    const both = about ? `${asked}\n\n${about}` : asked
    const told = both.length > MAX_REQUEST ? asked : both
    db.transaction(() => {
        db.query(
            `INSERT INTO findings (id, app_id, watcher, detector, kind, subject, severity, title, detail, evidence, fix, state, first_seen, last_seen)
             VALUES ($id, $appId, 'review', $detector, 'request', $subject, 'medium', $title, $detail, 'null', 'feature', 'open', $ts, $ts)`,
        ).run({
            id,
            appId,
            detector: REQUEST_DETECTOR,
            subject,
            title: line.length > 120 ? `${line.slice(0, 117)}...` : line,
            detail: told,
            ts,
        })
        patchChange(db, id, { asked: told, acceptedAt: ts })
        recordEvent(db, {
            ts,
            appId,
            findingId: id,
            actor: 'user',
            action: 'requested',
        })
        recordState(db, id, now)
    })()
    return id
}

export type QuestionRow = {
    id: number
    changeId: string
    text: string
    options: string[]
    askedAt: string
    answer: string | null
    answeredAt: string | null
}

const QUESTION = `id, change_id AS changeId, text, options, asked_at AS askedAt, answer, answered_at AS answeredAt`

const toQuestion = (
    row: Omit<QuestionRow, 'options'> & { options: string },
): QuestionRow => ({ ...row, options: JSON.parse(row.options) as string[] })

export function lastQuestion(db: Db, changeId: string): QuestionRow | null {
    const row = db
        .query<Omit<QuestionRow, 'options'> & { options: string }, [string]>(
            `SELECT ${QUESTION} FROM questions WHERE change_id = ? ORDER BY id DESC LIMIT 1`,
        )
        .get(changeId)
    return row ? toQuestion(row) : null
}

export function openQuestion(db: Db, changeId: string): QuestionRow | null {
    const last = lastQuestion(db, changeId)
    return last && last.answeredAt === null ? last : null
}

export function askQuestion(
    db: Db,
    changeId: string,
    text: string,
    options: string[],
    now: Date,
): number {
    const finding = getFinding(db, changeId)
    if (!finding) throw new UserError('This change does not exist')
    const ts = now.toISOString()
    return db.transaction(() => {
        const { lastInsertRowid } = db
            .query(
                'INSERT INTO questions (change_id, text, options, asked_at) VALUES (?, ?, ?, ?)',
            )
            .run(changeId, text, JSON.stringify(options), ts)
        recordState(db, changeId, now)
        recordEvent(db, {
            ts,
            appId: finding.appId,
            findingId: changeId,
            actor: 'agent',
            action: 'question_asked',
            detail: { text, options },
        })
        return Number(lastInsertRowid)
    })()
}

export function answerQuestion(
    db: Db,
    changeId: string,
    questionId: number,
    answer: string,
    now: Date,
): void {
    const finding = getFinding(db, changeId)
    if (!finding) throw new UserError('This change does not exist')
    const question = openQuestion(db, changeId)
    if (!question || question.id !== questionId)
        throw new TransitionError('This question was answered already')
    const text = answer.trim()
    if (!text) throw new TransitionError('Choose or write an answer first')
    const ts = now.toISOString()
    db.transaction(() => {
        db.query(
            'UPDATE questions SET answer = ?, answered_at = ? WHERE id = ?',
        ).run(text, ts, questionId)
        patchChange(db, changeId, {
            unblockedAt: ts,
            acceptedAt: getChange(db, changeId).acceptedAt ?? ts,
        })
        if (finding.state === 'needs_you')
            transition(db, changeId, 'open', { actor: 'user', now })
        recordState(db, changeId, now)
        recordEvent(db, {
            ts,
            appId: finding.appId,
            findingId: changeId,
            actor: 'user',
            action: 'question_answered',
            detail: { question: question.text, answer: text },
        })
    })()
}
