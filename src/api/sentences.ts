import type { Attempt, Proof } from '../core/attempts.ts'
import type { ChangeRow } from '../core/changes.ts'
import type { Db } from '../core/db.ts'
import type { Finding } from '../core/finding.ts'
import { type Lane, laneOf } from '../core/focus.ts'
import type { ChangeState, Outcome } from '../core/types.ts'
import { REDO } from '../fix/stuck.ts'
import { ALREADY_RED, BIG_JUMP } from '../fix/verdict.ts'
import type { Delivery, Failure } from './product.ts'

const TECHNICAL =
    /\b(branch(es)?|pull requests?|PRs?|merg(e|es|ed|ing)|commit(s|ted)?|lockfiles?|CI|test suites?|findings?|watchers?|detectors?|tiers?|polic(y|ies)|sandbox(ed)?|repositor(y|ies)|repos?|workflows?|stderr|exit code)\b|\.lockb?\b|-lock\.(json|yaml)\b|(^|\s)[~.]?\/\S+|\w+\/\w+\/|`/i

export const isPlain = (text: string): boolean => !TECHNICAL.test(text)

const WHAT: Record<Lane, string> = {
    security: 'Close a security hole',
    breakage: 'Repair something that stopped working',
    bug: 'Repair a bug',
    update: 'Update the building blocks',
    new: 'Add something new',
    other: 'Improve the app',
}

const WHY: Record<Lane, string> = {
    security: 'Someone could use it against you or the people using your app.',
    breakage: 'Something in this app does not work as it should.',
    bug: 'People using your app can run into it.',
    update: 'Newer versions bring repairs and keep the app safe.',
    new: 'It could be useful to the people using your app.',
    other: 'It makes the app more reliable.',
}

const NO_CHECKS =
    'Without them, a change that breaks the app is only noticed by the people using it.'

const firstSentence = (text: string): string =>
    /^.*?[.!?](?=\s|$)/s.exec(text.trim())?.[0].replace(/\s+/g, ' ') ?? ''

export function whatOf(finding: Finding, change: ChangeRow): string {
    // A title does not change under the eyes of who follows the work.
    if (change.asked && ['open', 'queued', 'fixing'].includes(finding.state))
        return finding.title
    if (change.what) return change.what
    if (change.asked) return finding.title
    return isPlain(finding.title) ? finding.title : WHAT[laneOf(finding)]
}

function redone(cause: string, state: ChangeState): string {
    const again =
        state === 'ready' || state === 'online' ? 'it was done again'
        : ['failed', 'tried', 'refused', 'undone'].includes(state) ?
            'it was tried again'
        :   'it is being done again'
    return `${cause}, so ${again}.`
}

export function whyOf(
    finding: Finding,
    change: ChangeRow,
    state: ChangeState,
): string {
    if (change.why && Object.values<string>(REDO).includes(change.why))
        return redone(change.why, state)
    if (
        change.why
        && ((change.why !== BIG_JUMP && change.why !== ALREADY_RED)
            || state === 'ready')
    )
        return change.why
    if (change.asked) return 'You asked for it.'
    if (finding.detector === 'ci/missing') return NO_CHECKS
    const said = firstSentence(finding.detail)
    return said && said.length <= 200 && isPlain(said) ?
            said
        :   WHY[laneOf(finding)]
}

export const NO_SCANNER =
    'Security holes cannot be checked: install osv-scanner on this computer'

export const noScanner = (db: Db, appId: string): boolean =>
    db
        .query<{ error: string | null }, [string]>(
            `SELECT error FROM runs WHERE app_id = ? AND detector = 'security/vuln'
             ORDER BY id DESC LIMIT 1`,
        )
        .get(appId)?.error === 'osv-scanner is not installed'

const OUTCOME: Record<Outcome, string | null> = {
    failed_gate: 'It did not work, so nothing was changed.',
    agent_failed: 'The AI did not finish the work. Nothing was changed.',
    error: 'Something went wrong on the way. Your app was not changed.',
    merged: null,
    proposed: null,
    parked: null,
    question: null,
}

export function deliveryOf(
    change: ChangeRow,
    state: ChangeState,
): Delivery | null {
    const { delivery, deliveryAt, deliveryNote } = change
    if (!delivery || !deliveryAt) return null
    const undone = state === 'undone'
    if (!undone && state !== 'online' && state !== 'failed') return null
    const sentence = {
        sent: undone ? 'Undone, and sent to your app.' : 'Sent to your app.',
        live:
            undone ?
                'Undone, sent, and your site answers.'
            :   'Sent, and your site answers.',
        saved:
            undone ?
                'Undone in the version saved on this computer.'
            :   'Saved on this computer.',
        failed:
            undone ?
                'Undone and sent, but your site does not work as it should.'
            :   'Sent, but your site does not work as it should.',
    }[delivery]
    return { state: delivery, sentence, note: deliveryNote, at: deliveryAt }
}

export function failureOf(
    state: ChangeState,
    change: ChangeRow,
    last: Attempt | null,
    onItsOwn: Pick<Failure, 'next' | 'retryAt'> | null,
): Failure | null {
    const ended = state === 'failed' || state === 'tried'
    const sentence =
        change.failure
        ?? (ended ?
            ((last?.outcome && OUTCOME[last.outcome])
            ?? 'It did not work. Nothing was changed.')
        :   null)
    if (!sentence) return null
    if (onItsOwn) return { sentence, ...onItsOwn }
    return {
        sentence,
        next:
            change.failureNext
            ?? (state === 'tried' ?
                'It stopped there. Ask it to try again, or say no to it.'
            :   'Ask it to try again, or say no to it.'),
        retryAt: null,
    }
}

const passedCount = (detail: string): number | null => {
    const found = /(\d+) tests pass|\((\d+) tests\)/.exec(detail)
    return found ? Number(found[1] ?? found[2]) : null
}

function checkWords(proof: Proof): string | null {
    if (proof.name === 'install') return 'The app installs'
    if (proof.name === 'gate:proof') {
        const count = passedCount(proof.detail)
        return (
            count === null ? "The app's own checks passed"
            : count === 1 ? '1 check passed'
            : `${count} checks passed`
        )
    }
    if (proof.name === 'gate:bug') return 'The bug no longer happens'
    if (proof.name === 'gate:start')
        return 'The app installs, builds and starts, and its page opens'
    if (proof.name === 'gate:rules') return 'Your rules are respected'
    if (proof.name === 'gate:no-secret') return 'No password was left inside'
    if (proof.name === 'gate:detector-clean')
        return /has no detector/.test(proof.detail) ? null : (
                'The problem is gone'
            )
    if (proof.name === 'gate:no-new-findings') return 'No new problem appeared'
    return null
}

export function checksOf(proofs: Proof[]): string[] {
    const words = proofs
        .filter((p) => p.ok && p.level !== 'not-run')
        .flatMap((p) => checkWords(p) ?? [])
    return [...new Set(words)]
}

const PURPOSE: Record<string, string> = {
    fix: 'Repairing',
    build: 'Making it',
    'review:security': 'Looking for security problems',
    'review:ideas': 'Looking for ideas',
    'review:health': 'Looking for what could break',
    'review:bugs': 'Looking for bugs',
}

export const purposeWords = (purpose: string): string =>
    PURPOSE[purpose] ?? 'Looking at the app'
