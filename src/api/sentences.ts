import { isNoticed } from '../core/noticed.ts'
import type { Attempt, Proof } from '../core/attempts.ts'
import type { ChangeRow } from '../core/changes.ts'
import type { Db } from '../core/db.ts'
import { isRemade } from '../core/events.ts'
import type { Finding } from '../core/finding.ts'
import { type Lane, laneOf } from '../core/focus.ts'
import type { ChangeState, Outcome } from '../core/types.ts'
import type { Shown } from '../core/yes.ts'
import { isLockfile } from '../fix/paths.ts'
import { doubtIn } from '../fix/sight.ts'
import { REDO } from '../fix/stuck.ts'
import {
    ALREADY_RED,
    BIG_JUMP,
    isNotAsShown,
    STILL_RED,
    isStillRed,
} from '../fix/verdict.ts'
import type { Delivery, Failure, Technical } from './product.ts'

const TECHNICAL =
    /\b(branch(es)?|pull requests?|PRs?|merg(e|es|ed|ing)|commit(s|ted)?|lockfiles?|CI|test suites?|findings?|watchers?|detectors?|tiers?|policy mode|sandbox(ed)?|repositor(y|ies)|repos?|workflows?|stderr|exit code)\b|\.lockb?\b|-lock\.(json|yaml)\b|(^|\s)[~.]?\/\S+|\w+\/\w+\/|`/i

// What only a program says: an option, how it ended, or its own name as typed (a sentence quotes or capitalises it).
const OPTION_OR_EXIT =
    /(^|[\s('])--?[a-z][\w-]*|\bexit(ed)?( (with )?(code|status))?:? +\d+|\bexit (code|status)\b/i
const PROGRAM =
    /(?<!["\w-])(np[mx]|pnpm|yarn|bun|node|deno|pip|uv|cargo|rustc|git|gh|nix|bwrap|bubblewrap|docker|podman|osv-scanner|gitleaks|python3?|pytest|tsc|eslint|oxlint|vite|vitest|jest|curl)(?![\w-])/

const LINK =
    /https?:\/\/\S+|[\w.+-]+@[\w-]+\.\w+|(?:\d{1,3}\.){3}\d{1,3}(?:\/\S*)?|(?:[\p{L}\p{N}-]+\.)+\p{L}{2,}(?:\/\S*)?/giu

export const linksIn = (text: string): string[] =>
    (text.match(LINK) ?? []).map((link) =>
        link.replace(/[.,;:!?)\]’'"»]+$/, '').toLowerCase(),
    )

export const isPlain = (text: string): boolean =>
    ![TECHNICAL, OPTION_OR_EXIT, PROGRAM].some((word) => word.test(text))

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

// A change is named by what it does; these are found under the name of the problem.
const REPAIR: Record<string, string> = {
    'ci/missing': 'Check the app each time it changes',
    'ci/red': 'Repair the checks of the app',
    'ci/update-branch-red': 'Make automatic updates work again',
    'ci/deprecated-runtime': 'Keep the checks of the app running',
    'deps/lockfile-missing': 'Record the exact versions the app uses',
    'deps/lockfile-drift': 'Bring the recorded versions up to date',
    'deps/nix-hash-stale': 'Make the app build again',
    'deps/flake-input-stale': 'Renew the tools the app is built with',
    'deps/runtime-eol': 'Move the app to a version that gets security repairs',
    'security/workflow-risk': 'Fix the version of the outside tools it uses',
}

const NO_CHECKS =
    'Today, a change that breaks the app is only noticed by the people using it.'

const firstSentence = (text: string): string =>
    /^.*?[.!?](?=\s|$)/s.exec(text.trim())?.[0].replace(/\s+/g, ' ') ?? ''

const isRedo = (change: ChangeRow): boolean =>
    change.why !== null && Object.values<string>(REDO).includes(change.why)

// It is ready again, and not as the owner last saw it.
export const isMadeAnew = (db: Db, change: ChangeRow): boolean =>
    isRedo(change) || isNotAsShown(change.why) || isRemade(db, change.id)

export function whatOf(finding: Finding, change: ChangeRow): string {
    const shownBefore =
        change.undoneAt !== null || change.refusedAt !== null || isRedo(change)
    // A title does not change under the eyes of who follows the work.
    if (
        change.asked
        && !(shownBefore && change.what)
        && ['open', 'queued', 'fixing'].includes(finding.state)
    )
        return finding.title
    if (change.what) return change.what
    if (change.asked) return finding.title
    const repair = REPAIR[finding.detector]
    if (repair && !['none', 'manual'].includes(finding.fix)) return repair
    return (
        isPlain(finding.title) ? finding.title
        : isNoticed(finding) ? WHAT.breakage
        : WHAT[laneOf(finding)]
    )
}

function redone(cause: string, state: ChangeState, made: boolean): string {
    const again =
        made ? 'it was done again'
        : state === 'failed' || state === 'tried' ? 'it was tried again'
        : 'it is being done again'
    return `${cause}, so ${again}.`
}

type Moved = {
    name: string
    from: string | null
    to: string | null
    where: string
}

const folderOf = (path = ''): string => path.split('/').slice(0, -1).join('/')

function movedIn(finding: Finding, shown: Shown | null): Moved[] {
    const evidence = (finding.evidence ?? {}) as {
        lockfile?: string
        input?: string
        lastModified?: string
        updates?: { name: string; from: string | null; to: string | null }[]
        packages?: {
            name: string
            manifest?: string
            current?: string
            target?: string
            coveredBy?: string | null
            installed?: string
            fixedIn?: string | null
        }[]
    }
    if (finding.kind === 'flake-input-stale')
        return [
            {
                name: evidence.input ?? '',
                from: evidence.lastModified?.slice(0, 10) ?? null,
                to: 'the newest',
                where: folderOf(evidence.lockfile),
            },
        ]
    const meant: Moved[] =
        evidence.updates?.map((each) => ({ ...each, where: '' }))
        ?? (evidence.packages ?? [])
            .filter((each) => !each.coveredBy)
            .map((each) => ({
                name: each.name,
                from: each.current ?? each.installed ?? null,
                to: each.target ?? each.fixedIn ?? null,
                where: folderOf(each.manifest ?? evidence.lockfile),
            }))
    if (!shown?.moved.length) return meant
    // What was made may have moved less than was meant, or to another version.
    return meant.flatMap((each) => {
        const found = shownFor(each, meant, shown.moved)
        return found ?
                [{ ...each, from: bare(found.from), to: bare(found.to) }]
            :   []
    })
}

const bare = (version: string | null): string | null =>
    version?.replace(/^[\s^~=<>v]+/, '') ?? null

// The same name may move in two folders; a lockfile holds exact versions, a manifest may not.
function shownFor(
    each: Moved,
    meant: Moved[],
    moved: Shown['moved'],
): Shown['moved'][number] | undefined {
    const named = moved.filter(({ name }) => name === each.name)
    return meant.filter(({ name }) => name === each.name).length > 1 ?
            named.find(({ path }) => folderOf(path) === each.where)
        :   (named.find(({ path }) => isLockfile(path)) ?? named[0])
}

const MOST_NAMED = 3

// What tells one update from another of the same name; null for a change that is none.
export function versionsOf(
    finding: Finding,
    shown: Shown | null,
): string | null {
    const moved = movedIn(finding, shown).filter(({ to }) => to)
    if (moved.length === 0) return null
    const named = moved
        .slice(0, MOST_NAMED)
        .map(({ name, from, to, where }) => {
            const versions = from ? `from ${from} to ${to}` : `to ${to}`
            return `${name} ${versions}${where ? ` in ${where}` : ''}`
        })
    const more = moved.length - named.length
    return `${named.join(', ')}${more > 0 ? ` and ${more} more` : ''}`
}

export function whyOf(
    finding: Finding,
    change: ChangeRow,
    state: ChangeState,
): string {
    const redo = isRedo(change)
    // Once it is settled, why it was made matters again, not how it got there.
    if (redo && !['online', 'undoing', 'undone', 'refused'].includes(state))
        return redone(change.why as string, state, finding.state === 'proposed')
    if (
        !redo
        && change.why
        && (!(
            [BIG_JUMP, ALREADY_RED, STILL_RED].includes(change.why)
            || isNotAsShown(change.why)
        )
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
    'Known security holes are not looked for: that takes osv-scanner, a free program to install on this computer.'

export const NO_SECRET_SCANNER =
    'Passwords and keys left in the app are looked for only in what a change adds: looking through the whole app takes gitleaks, a free program to install on this computer.'

const lacks = (db: Db, appId: string, detector: string, error: RegExp) =>
    error.test(
        db
            .query<{ error: string | null }, [string, string]>(
                `SELECT error FROM runs WHERE app_id = ? AND detector = ?
                 ORDER BY id DESC LIMIT 1`,
            )
            .get(appId, detector)?.error ?? '',
    )

export const noScanner = (db: Db, appId: string): boolean =>
    lacks(db, appId, 'security/vuln', /^osv-scanner is not installed$/)

export const noSecretScanner = (db: Db, appId: string): boolean =>
    lacks(db, appId, 'security/secret', /^gitleaks is not installed$/)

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
        sent:
            undone ?
                'Undone in the version kept online.'
            :   'It is in the version of your app kept online.',
        live:
            undone ?
                'Undone, and your site answers.'
            :   'It is online, and your site answers.',
        saved:
            undone ?
                'Undone in the version saved on this computer.'
            :   'Saved on this computer.',
        failed:
            undone ?
                'Undone, but your site does not work as it should.'
            :   'It is online, but your site does not work as it should.',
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
    const next =
        change.failureNext
        ?? (state === 'tried' ?
            'It stopped there. Ask it to try again, or say no to it.'
        :   'Ask it to try again, or say no to it.')
    return {
        sentence,
        // Once tried and ended, the button that says no reads « Give up on it ».
        next:
            ended ?
                next
                    .replace('Say no to it', 'Give up on it')
                    .replace('say no to it', 'give up on it')
            :   next,
        retryAt: null,
    }
}

const passedCount = (detail: string): number | null => {
    const found = /(\d+) tests pass|\((\d+) tests\)/.exec(detail)
    return found ? Number(found[1] ?? found[2]) : null
}

const CHECK: Record<string, string> = {
    install: 'The app installs',
    'gate:proof': "The app's own checks pass",
    'gate:bug': 'The bug no longer happens',
    'gate:start': 'The app installs, builds and starts, and its page opens',
    'start:look': 'Its page is not empty and shows no error',
    'gate:rules': 'Your rules are respected',
    'gate:no-secret': 'No password was left inside',
    'gate:detector-clean': 'The problem is gone',
    'gate:no-new-findings': 'No new problem appeared',
}

// Worth a line only when they stopped the change.
const STOPPED_BY: Record<string, string> = {
    baseline: 'The app worked before the change',
    apply: 'The change could be made',
    agent: 'The AI finished the work',
    publish: 'The change could be sent',
    'pr-checks': 'The checks where its code lives pass',
    'gate:older': 'No building block goes back to an older version',
    'gate:paths': 'Only the files it may touch were changed',
    'gate:tests-kept': "None of the app's checks was removed",
    'gate:test-integrity': "None of the app's checks was weakened",
    'gate:install': 'The app still installs',
    'gate:lockfile': 'The exact versions the app uses are recorded',
}

const BUILD_ONLY = /^(npm|bun|pnpm|yarn) run build passes/

// Some problems have nothing to look for them again: older proofs count that as passed.
const lookedAgain = (proof: Proof): boolean =>
    proof.name !== 'gate:detector-clean'
    || !/has no detector|reads the remote runs/.test(proof.detail)

export function checksOf(
    proofs: Proof[],
    plainUpdate = false,
): Technical['checks'] {
    const checks = new Map<string, Technical['checks'][number]['result']>()
    for (const proof of proofs) {
        const ran = proof.level !== 'not-run' && lookedAgain(proof)
        const name =
            isStillRed([proof]) ?
                "The app's own checks fail no more than before"
            : plainUpdate && proof.name === 'gate:detector-clean' ?
                'The update is in place'
            :   (CHECK[proof.name]
                ?? (ran && !proof.ok ? STOPPED_BY[proof.name] : undefined))
        if (!name) continue
        const unread = !ran && !/an earlier gate failed/.test(proof.detail)
        const none =
            proof.name === 'gate:proof'
            && (unread
                || (proof.ok
                    && (passedCount(proof.detail) === 0
                        || BUILD_ONLY.test(proof.detail))))
        if (none) checks.set('Checks of its own', 'none')
        else if (unread) continue
        else if (!ran) checks.set(name, checks.get(name) ?? 'not checked')
        else if (checks.get(name) !== 'no')
            checks.set(name, proof.ok ? 'yes' : 'no')
    }
    return [...checks].map(([name, result]) => ({ name, result }))
}

export const ASK_CHECKS =
    'Add checks that show the main things people do still work'

export function proofOf(
    proofs: Proof[],
    pictures: string | null,
    plainUpdate = false,
): string | null {
    const passed = new Map(
        proofs
            .filter(
                (proof) =>
                    proof.ok
                    && proof.level !== 'not-run'
                    && lookedAgain(proof)
                    && !isStillRed([proof]),
            )
            .map((proof) => [proof.name, proof.detail]),
    )
    const proof = passed.get('gate:proof')
    const built = BUILD_ONLY.test(proof ?? '')
    const own = built || passedCount(proof ?? '') === 0 ? undefined : proof
    const count = own === undefined ? null : passedCount(own)
    const checks =
        own === undefined ? null
        : count === null ? 'own checks pass'
        : count === 1 ? 'one check passes'
        : `${count} checks pass`
    const app =
        passed.has('gate:start') && doubtIn(proofs, false) === null ?
            `the app opens${checks ? ` and its ${checks}` : ''}`
        : checks ? `the app's ${checks}`
        : built ? 'the app builds'
        : passed.has('install') ? 'the app installs'
        : null
    const gone =
        passed.has('gate:bug') ? 'the bug no longer happens'
        : passed.has('gate:detector-clean') && !plainUpdate ?
            'the problem is gone'
        :   null
    const told = [gone, app]
        .filter((part) => part !== null)
        .join(app?.includes(' and ') ? ', ' : ' and ')
    if (!told) return null
    const sentence = `${told.charAt(0).toUpperCase()}${told.slice(1)}.`
    return pictures ? `${sentence} ${pictures}` : sentence
}

const PURPOSE: Record<string, string> = {
    fix: 'Repairing',
    build: 'Making it',
    rules: 'Reading your rules',
    say: 'Answering you',
    'review:security': 'Looking for security problems',
    'review:ideas': 'Looking for ideas',
    'review:health': 'Looking for what could break',
    'review:bugs': 'Looking for bugs',
}

export const purposeWords = (purpose: string): string =>
    PURPOSE[purpose] ?? 'Looking at the app'
