import { type AgentRunRow, agentRunsOf } from '../agent/record.ts'
import { listAttempts, type Attempt } from '../core/attempts.ts'
import {
    type ChangeRow,
    type QuestionRow,
    changeState,
    getChange,
    isStopping,
    lastQuestion,
} from '../core/changes.ts'
import { BRAND } from '../core/brand.ts'
import type { Db } from '../core/db.ts'
import { UserError } from '../core/errors.ts'
import { type Finding, getFinding, mergeStillLive } from '../core/finding.ts'
import { kindOf } from '../core/focus.ts'
import { isGloballyPaused } from '../core/meta.ts'
import { onlineState } from '../core/online.ts'
import { sendingOf } from '../core/sending.ts'
import { isNoticed } from '../core/noticed.ts'
import { type RunEvent, runEventsOf } from '../core/live.ts'
import { requireApp } from '../core/registry.ts'
import type { ChangeState, Json } from '../core/types.ts'
import { whysOf } from '../core/whys.ts'
import { ENDINGS, brokenEnding } from '../fix/endings.ts'
import { keptOf } from '../fix/judge.ts'
import type { WaitFor } from '../fix/eligibility.ts'
import { isLocked } from '../fix/lock.ts'
import { nextCandidates } from '../fix/queue.ts'
import { ended } from './headline.ts'
import { type Outlook, holdWords, loadOutlook, whenIn } from './outlook.ts'
import type {
    AgentRun,
    Change,
    ChangeSummary,
    Failure,
    Question,
    RunStory,
    Told,
} from './product.ts'
import { doubtIn } from '../fix/sight.ts'
import { placeOf, seenOf } from './pictures.ts'
import { saysAbout } from './says.ts'
import type { QueryEnv } from './queries.ts'
import {
    checksOf,
    deliveryOf,
    failureOf,
    isPlain,
    proofOf,
    purposeWords,
    whatOf,
    whyOf,
} from './sentences.ts'

export const madeOf = (db: Db, id: string): string | null => {
    const last = listAttempts(db, id).findLast(
        ({ outcome }) => outcome === 'proposed' || outcome === 'merged',
    )
    return last ? (last.headSha ?? String(last.n)) : null
}

export function requireChange(db: Db, id: string): Finding {
    const finding = getFinding(db, id)
    if (!finding) throw new UserError('This change does not exist')
    return finding
}

export const isWorkedOn = (env: QueryEnv, appId: string): boolean =>
    isLocked(`${env.home}/work/${appId}.lock`)

// A stop in the middle of the work leaves it stored as being worked on.
export function shownState(env: QueryEnv, finding: Finding): ChangeState {
    const state = changeState(env.db, finding)
    const beingMade =
        state === 'working'
        || (state === 'going-online' && finding.state !== 'proposed')
    return (
            beingMade
                && (finding.state === 'open' || !isWorkedOn(env, finding.appId))
        ) ?
            'planned'
        :   state
}

export const canStop = (
    db: Db,
    finding: Finding,
    state: ChangeState,
): boolean =>
    !sendingOf(db, finding.id)
    && (state === 'working'
        || (state === 'going-online'
            && ['fixing', 'proposed'].includes(finding.state)))

const UNDO_MS = 7 * 24 * 60 * 60_000

const PLANTED =
    'Something written in this app tried to give the AI orders of its own. It did not follow them.'

const ANSWERS_AGAIN: Failure = {
    sentence:
        'It was not undone: the place your app is kept did not answer then. It does now.',
    next: 'You can undo it again.',
    retryAt: null,
}

const NO_UNDO = new Set<string>([
    ENDINGS.undoClash.failure,
    ENDINGS.undoBreaks.failure,
    ENDINGS.undoGone.failure,
])

export const canUndo = (
    db: Db,
    finding: Finding,
    state: ChangeState,
    now: Date,
): boolean =>
    !NO_UNDO.has(getChange(db, finding.id).failure ?? '')
    && (mergeStillLive(db, finding) ?
        state === 'failed'
    :   state === 'online'
        && finding.state === 'merged'
        && finding.mergedSha !== null
        && finding.mergedAt !== null
        && now.getTime() - Date.parse(finding.mergedAt) <= UNDO_MS)

export const isIdea = (finding: Finding, change: ChangeRow): boolean =>
    (finding.fix === 'feature' || isNoticed(finding))
    && finding.state === 'open'
    && !finding.hold
    && finding.intent === null
    && finding.attempts === 0
    && change.acceptedAt === null

export const toQuestion = (row: QuestionRow | null): Question | null =>
    row && {
        id: row.id,
        text: row.text,
        options: row.options,
        answer: row.answer,
        askedAt: row.askedAt,
        answeredAt: row.answeredAt,
    }

function lastMoved(db: Db, finding: Finding): string {
    if (finding.state === 'merged' || finding.state === 'resolved')
        return finding.mergedAt ?? finding.resolvedAt ?? finding.firstSeen
    return lastEvent(db, finding)
}

function lastEvent(db: Db, finding: Finding): string {
    return (
        db
            .query<{ ts: string }, [string]>(
                "SELECT ts FROM events WHERE finding_id = ? AND actor != 'watcher' ORDER BY id DESC LIMIT 1",
            )
            .get(finding.id)?.ts ?? finding.firstSeen
    )
}

const DIFFERS: Record<string, string> = {
    failed_gate: ', this time with the help of the AI',
    agent_failed: ', this time knowing what went wrong',
    error: ', in case it was a passing problem',
}

// What the program will do with a failed change without being asked, null when nothing.
function onItsOwn(
    env: QueryEnv,
    outlook: Outlook,
    finding: Finding,
): Pick<Failure, 'next' | 'retryAt'> | null {
    if (finding.state !== 'open' || !outlook.running) return null
    const next = outlook.look(finding)
    const differs =
        DIFFERS[listAttempts(env.db, finding.id).at(-1)?.outcome ?? ''] ?? ''
    const again = `It will try again by itself${differs}.`
    if (next.will === 'run') return { next: again, retryAt: null }
    if (next.will === 'later')
        return {
            next:
                next.until ?
                    `It will try again by itself ${whenIn(env).at(next.until, env.ctx.now().getTime())}${differs}.`
                :   again,
            retryAt: next.until,
        }
    if (next.will === 'never' || next.waitFor === 'answer') return null
    const waiting = {
        paused: 'It waits while this is paused.',
        'sign-in': `Once you ${outlook.signIn}, it goes on by itself.`,
        checks: "It goes on by itself once the app's own checks pass again.",
        sandbox: `It waits until ${outlook.separation?.waits}.`,
    }
    return { next: waiting[next.waitFor], retryAt: null }
}

export function failureFor(
    env: QueryEnv,
    finding: Finding,
    change: ChangeRow,
    state: ChangeState,
    outlook: Outlook,
): Failure | null {
    const online = onlineState(env.db, finding.appId)
    if (
        finding.state === 'merged'
        && change.failure === ENDINGS.unreachable.failure
        && !online?.problem
        && (online?.readAt ?? '') > lastEvent(env.db, finding)
    )
        return ANSWERS_AGAIN
    const last = listAttempts(env.db, finding.id).at(-1) ?? null
    const failure = failureOf(
        state,
        change,
        last,
        state === 'failed' ? onItsOwn(env, outlook, finding) : null,
    )
    const said = whysOf(env.db, finding.id).find((rule) =>
        change.failure?.startsWith(brokenEnding({ rule }).failure),
    )
    const hindrance = hindranceOf(change, last)
    if (failure && hindrance)
        return {
            ...failure,
            sentence: `The AI looked and did not do it. It says: “${hindrance}” Nothing was changed.`,
        }
    return failure && said ?
            {
                sentence: `It went against what you said, “${said}”, so nothing was changed.`,
                next: failure.next.replace(/^Change the rule/, 'Try again'),
                retryAt: failure.retryAt,
            }
        :   failure
}

// What a change that has not started waits for, null once it has.
function nextFor(
    env: QueryEnv,
    outlook: Outlook,
    finding: Finding,
    change: ChangeRow,
    state: ChangeState,
): string | null {
    if (state !== 'planned') return null
    if (isIdea(finding, change))
        return isNoticed(finding) ?
                'Seen while doing something else, so it waits for your yes.'
            :   'An idea, waiting for your yes.'
    if (!requireApp(env.db, finding.appId).focus)
        return 'It waits until you choose a job for the app.'
    if (!outlook.readable(finding.appId))
        return 'In line. It starts once the settings file of the app can be read.'
    const next = outlook.look(finding)
    if (next.will === 'never') return 'It is not part of the job you chose.'
    if (next.will === 'wait' && next.waitFor === 'paused')
        return isGloballyPaused(env.db) ?
                'In line. It starts once you resume.'
            :   'In line. It starts once its app is no longer paused.'
    if (!outlook.running)
        return env.ctx.dry ?
                'In line. Nothing is worked on in a dry run.'
            :   `In line. It starts once ${BRAND} is started.`
    if (next.will === 'wait')
        return {
            answer: 'It waits for your answer.',
            checks: "It starts by itself once the app's own checks pass again.",
            'sign-in': `In line. It starts once you ${outlook.signIn}.`,
            sandbox: `In line. It starts once ${outlook.separation?.waits}.`,
        }[next.waitFor as Exclude<WaitFor, 'paused'>]
    if (next.will === 'later') return ended(holdWords(env, outlook, next))
    const [first] = nextCandidates(env.db, { app: finding.appId, orders: true })
    return (
            first === finding.id
                && outlook.free
                && !isWorkedOn(env, finding.appId)
        ) ?
            'It starts in a moment.'
        :   'In line. It starts when its turn comes.'
}

export function summaryOf(
    env: QueryEnv,
    finding: Finding,
    outlook: Outlook,
): ChangeSummary {
    const change = getChange(env.db, finding.id)
    const state = shownState(env, finding)
    return {
        id: finding.id,
        projectId: finding.appId,
        what: whatOf(finding, change),
        why: whyOf(finding, change, state),
        kind: kindOf(finding),
        state,
        at: lastMoved(env.db, finding),
        asked: change.asked !== null,
        canUndo: canUndo(env.db, finding, state, env.ctx.now()),
        failure: failureFor(env, finding, change, state, outlook),
        next: nextFor(env, outlook, finding, change, state),
    }
}

const sum = (values: (number | null)[]): number | null => {
    const known = values.filter((value) => value !== null)
    return known.length > 0 ? known.reduce((a, b) => a + b, 0) : null
}

export const costShareOf = (db: Db, id: string): number | null =>
    sum(agentRunsOf(db, id).map((run) => run.weekShare))

const glossed = ({ what, why }: ChangeSummary): string =>
    /building block/i.test(what) ?
        `${ended(why)} Building blocks are the ready-made parts your app is made with.`
    :   why

const MOST_SAID = 300

// What the AI says stood in the way, when it said it in plain words.
function hindranceOf(change: ChangeRow, last: Attempt | null): string | null {
    if (change.failure !== ENDINGS.impossible.failure) return null
    const said = /^the agent says \w+: ([\s\S]+)$/.exec(last?.error ?? '')?.[1]
    const plain = said?.replace(/\s+/g, ' ').trim()
    return plain && plain.length <= MOST_SAID && isPlain(plain) ?
            ended(plain)
        :   null
}

function ifItGoesWrong(
    state: ChangeState,
    undoable: boolean,
    ours: boolean,
    refused: boolean,
): string {
    if (undoable) return 'Undo puts your app back as it was before this change.'
    // Why not was just said, with what to do.
    if (refused) return ''
    if (state === 'online' && !ours)
        return 'Your app had it already, so there is nothing to undo.'
    if (state === 'online')
        return 'It has been online for more than a week, so it is no longer undone from here. Ask for the opposite change to go back.'
    if (state === 'undone' || state === 'refused')
        return 'Your app does not have this change.'
    return 'Once it is online, Undo on this page puts your app back as it was.'
}

const STOPPED = new Set<string>(['failed_gate', 'agent_failed', 'error'])

const toRun = (db: Db, run: AgentRunRow): AgentRun => ({
    id: run.id,
    purpose: purposeWords(run.purpose),
    engine: run.engine,
    startedAt: run.startedAt,
    endedAt: run.endedAt,
    told: runEventsOf(db, run.id).length > 0,
})

function toldOf({
    id,
    ts,
    sentence,
    detail,
}: RunEvent & { detail: Json }): Told {
    const event = (detail ?? {}) as {
        type?: string
        text?: string
        target?: string | null
        command?: string
    }
    const line = { id, at: ts }
    return event.type === 'say' && event.text?.trim() ?
            { ...line, kind: 'said', text: event.text.trim(), on: null }
        :   {
                ...line,
                kind: 'did',
                text: sentence,
                on: event.target ?? event.command ?? null,
            }
}

export function runOf(env: QueryEnv, id: string, run: string): RunStory {
    const { db } = env
    const finding = requireChange(db, id)
    const row = agentRunsOf(db, id).find((each) => String(each.id) === run)
    if (!row) throw new UserError('This record no longer exists')
    return {
        ...toRun(db, row),
        projectId: finding.appId,
        changeId: id,
        what: whatOf(finding, getChange(db, id)),
        lines: runEventsOf(db, row.id).map(toldOf),
    }
}

export async function changeOf(env: QueryEnv, id: string): Promise<Change> {
    const { db } = env
    requireChange(db, id)
    const outlook = await loadOutlook(env)
    const finding = requireChange(db, id)
    const change = getChange(db, id)
    const summary = summaryOf(env, finding, outlook)
    const attempts = listAttempts(db, id)
    const last = attempts.at(-1) ?? null
    const runs = agentRunsOf(db, id)
    const whys = whysOf(db, id)
    const moving = !['planned', 'failed', 'tried'].includes(summary.state)
    const seen = seenOf(env.home, change.beforePicture, change.afterPicture)
    const isPlainUpdate = ['outdated', 'flake-input-stale'].includes(
        finding.kind,
    )
    const proven = ['merged', 'proposed'].includes(last?.outcome ?? '')
    const stoppable = canStop(db, finding, summary.state)
    const doubt =
        (proven
            && (last?.proofs.find(({ name }) => name === 'start:unopened')
                ?.detail
                ?? doubtIn(last?.proofs ?? [], true)))
        || null
    const planted = attempts.some((attempt) =>
        attempt.proofs.some((proof) => proof.name === 'planted'),
    )
    return {
        ...summary,
        says: saysAbout(db, finding, summary, {
            attempt: proven ? (last?.n ?? null) : null,
            told: seen.told,
            differs: seen.differs ?? false,
            doubted: doubt !== null || planted,
        }),
        made: madeOf(db, id),
        why: glossed(summary),
        idea:
            isIdea(finding, change)
            && requireApp(db, finding.appId).focus === 'build',
        step: moving ? change.step : null,
        stepStartedAt: moving ? change.stepStartedAt : null,
        canStop: stoppable,
        stopping: stoppable && isStopping(db, id),
        proof:
            proven && last ?
                proofOf(last.proofs, seen.told, isPlainUpdate)
            :   null,
        kept: keptOf(last?.proofs ?? [])
            .filter(
                ({ rule }) =>
                    !change.failure?.startsWith(brokenEnding({ rule }).failure),
            )
            .map(({ names, rule }) =>
                whys.includes(rule) ?
                    `You said “${rule}”, so ${names} stayed out of it.`
                :   `Your rule “${rule}” kept ${names} out of it.`,
            ),
        whys,
        seen: doubt,
        warning: planted ? PLANTED : null,
        before: seen.before,
        after: seen.after,
        trial:
            (await env.trials?.shown(env, finding, summary.state)) ?? null,
        spot: seen.spot,
        place: placeOf(env.home, change.afterPicture),
        costShare: sum(runs.map((run) => run.weekShare)),
        costUsd:
            outlook.ai.billing === 'key' ?
                (sum(runs.map((run) => run.costUsd))
                ?? sum(attempts.map((attempt) => attempt.costUsd)))
            :   null,
        ifItGoesWrong: ifItGoesWrong(
            summary.state,
            summary.canUndo,
            finding.state !== 'resolved' || finding.mergedSha !== null,
            NO_UNDO.has(change.failure ?? ''),
        ),
        question: toQuestion(lastQuestion(db, id)),
        delivery: deliveryOf(change, summary.state),
        technical: {
            title: finding.title,
            detail: finding.detail,
            branch: finding.branch,
            link: finding.prUrl,
            commit: finding.mergedSha,
            files: last?.diff?.files ?? [],
            checks: checksOf(last?.proofs ?? [], isPlainUpdate),
            leftOut:
                last?.proofs.find((proof) => proof.name === 'left-out')?.detail
                ?? null,
            error:
                STOPPED.has(last?.outcome ?? '') ? (last?.error ?? null) : null,
            runs: runs.map((run) => toRun(db, run)),
        },
    }
}
