import { isNoticed } from '../core/noticed.ts'
import { folderGone } from '../core/folder.ts'
import { runningAgents } from '../agent/record.ts'
import { shareBackAt } from '../core/allowance.ts'
import { foundNothing, kindsFor } from '../review/schedule.ts'
import type { ReviewKind } from '../review/types.ts'
import { BRAND } from '../core/brand.ts'
import { getChange, openQuestion } from '../core/changes.ts'
import { UserError } from '../core/errors.ts'
import { type Finding, getFinding } from '../core/finding.ts'
import { compareVersions } from '../core/semver.ts'
import { getMeta, isGloballyPaused, setMeta } from '../core/meta.ts'
import { onlineState, ownWorkWaiting } from '../core/online.ts'
import { type App, listApps, addressOf } from '../core/registry.ts'
import { SCANS_WAITING_KEY, dueRows } from '../daemon/scan-phase.ts'
import { DETECTORS } from '../detectors/index.ts'
import type { Next } from '../fix/eligibility.ts'
import { nextCandidates } from '../fix/queue.ts'
import { browserWanted } from '../fix/look.ts'
import {
    costShareOf,
    failureFor,
    isIdea,
    shownState,
    summaryOf,
    toQuestion,
    madeOf,
} from './change.ts'
import {
    type Later,
    type Outlook,
    aiHold,
    goesOn,
    holdWords,
    loadOutlook,
    whenIn,
} from './outlook.ts'
import { heldOf } from '../fix/judge.ts'
import { PAST } from '../core/past.ts'
import { capital, ended, headlineOf } from './headline.ts'
import type {
    AppState,
    ChangeSummary,
    Home,
    NeedsYou,
    NextItem,
    NowItem,
    Project,
    ProjectCard,
    Status,
    StoppedBecause,
} from './product.ts'
import { type QueryEnv, startWith } from './queries.ts'
import { pagesOf, pictureUrl } from './pictures.ts'
import { triedOf } from '../core/tried.ts'
import { hasOwnChecks } from '../core/checks.ts'
import { HAS_YES, shownOf } from '../core/yes.ts'
import {
    ASK_CHECKS,
    isMadeAnew,
    NO_SCANNER,
    noScanner,
    NO_SECRET_SCANNER,
    noSecretScanner,
    purposeWords,
    whatOf,
    versionsOf,
} from './sentences.ts'
import { HINDERED, type Lagging, laggingOf, wordsFor } from '../fix/bring.ts'
import { settingsOf } from '../fix/settings.ts'
import { startState } from '../fix/starts.ts'
import { notStarting } from '../fix/trouble.ts'

const MINUTE = 60_000
const DAY = 24 * 60 * MINUTE
const VISIT_GAP = 30 * MINUTE
const FIRST_VISIT = 7 * DAY
const DONE = 50

export function requireProject(env: QueryEnv, id: string): App {
    const app = listApps(env.db).find((a) => a.id === id)
    if (!app) throw new UserError('This app does not exist')
    return app
}

const count = (n: number, one: string, many: string): string =>
    n === 1 ? `1 ${one}` : `${n} ${many}`

function findingsWhere(
    env: QueryEnv,
    where: string,
    appId: string | null,
): Finding[] {
    return env.db
        .query<{ id: string }, [string | null, string | null]>(
            `SELECT f.id FROM findings f JOIN apps a ON a.id = f.app_id
             WHERE a.focus IS NOT NULL AND (? IS NULL OR f.app_id = ?) AND (${where})
             ORDER BY f.first_seen, f.id`,
        )
        .all(appId, appId)
        .flatMap(({ id }) => getFinding(env.db, id) ?? [])
}

function nowItems(env: QueryEnv, appId: string | null = null): NowItem[] {
    const items = findingsWhere(
        env,
        `f.state IN ('queued', 'fixing') OR f.intent IN ('approve', 'undo') OR ${HAS_YES}`,
        appId,
    ).flatMap((finding): NowItem[] => {
        const change = getChange(env.db, finding.id)
        const state = shownState(env, finding)
        const what = whatOf(finding, change)
        if (state === 'working')
            return [
                {
                    projectId: finding.appId,
                    changeId: finding.id,
                    what,
                    step: change.step,
                    stepStartedAt: change.stepStartedAt,
                },
            ]
        if (state !== 'going-online' && state !== 'undoing') return []
        return [
            {
                projectId: finding.appId,
                changeId: finding.id,
                what,
                step: state === 'going-online' ? 'online' : null,
                stepStartedAt: null,
            },
        ]
    })
    for (const run of runningAgents(env.db)) {
        if (run.changeId || !run.appId || (appId && run.appId !== appId))
            continue
        if (!env.runner?.working().includes(run.appId)) continue
        items.push({
            projectId: run.appId,
            changeId: null,
            what: purposeWords(run.purpose),
            step: null,
            stepStartedAt: run.startedAt,
        })
    }
    return items
}

const NEEDS_ORDER: NeedsYou['type'][] = ['ready', 'question', 'failure', 'idea']

// What makes an app nicer to look after, and breaks nothing when nobody answers.
const EXTRAS = new Set(['ci/missing', 'deps/lockfile-missing'])

type Asked = NeedsYou & { extra: boolean; group: string | null }

function askedOf(env: QueryEnv, outlook: Outlook): Asked[] {
    const focusOf = new Map(listApps(env.db).map((a) => [a.id, a.focus]))
    return findingsWhere(
        env,
        "f.state IN ('proposed', 'needs_you', 'gave_up') OR (f.state = 'open' AND (f.fix = 'feature' OR f.detector = 'review/noticed'))",
        null,
    )
        .flatMap((finding): Asked[] => {
            if (finding.intent) return []
            const change = getChange(env.db, finding.id)
            const question = openQuestion(env.db, finding.id)
            const type: NeedsYou['type'] | null =
                finding.state === 'proposed' ? 'ready'
                : finding.state !== 'open' ?
                    question ? 'question'
                    :   'failure'
                : (
                    isIdea(finding, change)
                    && (isNoticed(finding)
                        || focusOf.get(finding.appId) === 'build')
                ) ?
                    'idea'
                :   null
            if (!type) return []
            const summary = summaryOf(env, finding, outlook)
            const what = whatOf(finding, change)
            const failure = failureFor(
                env,
                finding,
                change,
                shownState(env, finding),
                outlook,
            )
            const madeAnew = type === 'ready' && isMadeAnew(env.db, change)
            const alike =
                type === 'ready'
                && !madeAnew
                && !failure
                && !change.asked
                && !['agent', 'feature'].includes(finding.fix)
            return [
                {
                    type,
                    projectId: finding.appId,
                    changeId: finding.id,
                    what,
                    why: summary.why,
                    madeAnew,
                    made: madeOf(env.db, finding.id),
                    versions: versionsOf(finding, shownOf(env.db, finding.id)),
                    since: question?.askedAt ?? summary.at,
                    question: type === 'question' ? toQuestion(question) : null,
                    failure,
                    noticed: isNoticed(finding),
                    stopped:
                        finding.watcher === 'prod'
                        && ['critical', 'high'].includes(finding.severity)
                        && stops(finding),
                    costShare: costShareOf(env.db, finding.id),
                    same: [],
                    extra:
                        (type === 'idea' && !isNoticed(finding))
                        || EXTRAS.has(finding.detector),
                    group: alike ? `${finding.detector} ${what}` : null,
                },
            ]
        })
        .toSorted(
            (a, b) =>
                NEEDS_ORDER.indexOf(a.type) - NEEDS_ORDER.indexOf(b.type)
                || a.since.localeCompare(b.since),
        )
}

const needOf = (
    { extra: _extra, group, ...need }: Asked,
    all: Asked[],
): NeedsYou => {
    const others =
        group ?
            all.filter(
                (each) =>
                    each.group === group && each.changeId !== need.changeId,
            )
        :   []
    return {
        ...need,
        same: others.map(({ projectId, changeId, made, versions }) => ({
            projectId,
            changeId,
            made,
            versions,
        })),
    }
}

// The same change on several apps is asked once.
const oncePerGroup = (all: Asked[]): NeedsYou[] =>
    all
        .filter(
            (each, i) =>
                !each.group
                || all.findIndex(({ group }) => group === each.group) === i,
        )
        .map((each) => needOf(each, all))

function doneSince(
    env: QueryEnv,
    outlook: Outlook,
    since: string,
    appId: string | null = null,
    // Said where they wait, so not here too.
    waiting: Set<string> = new Set(),
): ChangeSummary[] {
    const listed = new Set(['online', 'undoing', 'undone', 'tried', 'failed'])
    // Set aside is news of nothing, but its app is where it is looked for.
    if (appId !== null) listed.add('refused')
    return findingsWhere(
        env,
        `(f.state IN ('merged', 'resolved') AND f.merged_sha IS NOT NULL)
         OR f.state = 'reverted'
         OR (f.state IN ('open', 'dismissed') AND f.intent IS NULL AND (f.attempts > 0
             OR EXISTS (SELECT 1 FROM changes c WHERE c.id = f.id
                 AND (c.undone_at IS NOT NULL OR c.refused_at IS NOT NULL))))`,
        appId,
    )
        .filter((finding) => !waiting.has(finding.id))
        .map((finding) => summaryOf(env, finding, outlook))
        .filter((change) => listed.has(change.state) && change.at >= since)
        .toSorted((a, b) => b.at.localeCompare(a.at))
        .slice(0, appId === null ? DONE : undefined)
}

type Queued = { id: string; what: string; next: Next }

// What the queue will take for an app, in its order, and what it will do with each.
function queueOf(env: QueryEnv, outlook: Outlook, app: App): Queued[] {
    if (!app.focus) return []
    return nextCandidates(env.db, { app: app.id, orders: true }).flatMap(
        (id): Queued[] => {
            const finding = getFinding(env.db, id) as Finding
            const next = outlook.look(finding)
            if (next.will === 'never') return []
            const what = whatOf(finding, getChange(env.db, id))
            return [{ id, what, next }]
        },
    )
}

const soonest = (holds: Later[]): Later | null =>
    holds.toSorted((a, b) => (a.until ?? '9').localeCompare(b.until ?? '9'))[0]
    ?? null

const holdsOf = (queue: Queued[]): Later[] =>
    queue.flatMap(({ next }) => (next.will === 'later' ? [next] : []))

const OF_THE_DAY = new Set(['tries', 'turn', 'changes', 'money'])

const isDaily = (held: Later): boolean => OF_THE_DAY.has(held.hold)

// Of one app, not of all of them.
const isItsOwn = (held: Later): boolean =>
    held.hold === 'turn' || held.hold === 'changes'

const waitsFor = (queue: Queued[], what: 'sign-in' | 'sandbox'): boolean =>
    queue.some(({ next }) => next.will === 'wait' && next.waitFor === what)

const runs = (queue: Queued[]): Queued | undefined =>
    queue.find(({ next }) => next.will === 'run')

type Looks = { looks: Map<string, string>; asked: string[] }

async function nextLooks(env: QueryEnv): Promise<Looks> {
    const looks = new Map<string, string>()
    const asked: string[] = []
    const now = env.ctx.now().toISOString()
    const { rows } = await dueRows(env.db, env.ctx, env.configDir, DETECTORS)
    for (const { appId, nextRun, reason } of rows) {
        if (!nextRun) continue
        if (reason === 'asked') asked.push(appId)
        const at = nextRun < now ? now : nextRun
        const known = looks.get(appId)
        if (!known || at < known) looks.set(appId, at)
    }
    return { looks, asked }
}

const isPausedNow = (env: QueryEnv, app: App): boolean =>
    app.paused || isGloballyPaused(env.db)

const looked = (env: QueryEnv, appId: string): boolean =>
    env.db
        .query(
            `SELECT 1 FROM runs WHERE app_id = ?1 AND ok = 1
             UNION SELECT 1 FROM reviews WHERE app_id = ?1 AND status = 'ok' LIMIT 1`,
        )
        .get(appId) !== null

function nextOf(
    env: QueryEnv,
    outlook: Outlook,
    app: App,
    looks: Map<string, string>,
): NextItem | null {
    if (!app.focus || isPausedNow(env, app) || !outlook.running) return null
    const held = outlook.reach(app.id)
    if (held?.hold === 'copying' || held?.hold === 'gone') return null
    if (held)
        return {
            at: held.until,
            projectId: app.id,
            sentence: `It tries to reach ${app.name} again`,
        }
    const queue = queueOf(env, outlook, app)
    const named = (change: Queued, at: string | null): NextItem => ({
        at,
        projectId: app.id,
        sentence:
            at ?
                `It goes on with ${app.name}`
            :   `Next for ${app.name}: ${change.what}`,
    })
    const first = runs(queue)
    if (first) return named(first, null)
    const hold = soonest(holdsOf(queue)) ?? partHold(env, app)
    if (hold?.hold === 'part')
        return {
            at: hold.until,
            projectId: app.id,
            sentence: `It goes on with ${app.name}`,
        }
    const waiting = queue.find(({ next }) => next === hold)
    if (waiting && hold?.until) return named(waiting, hold.until)
    const at = looks.get(app.id)
    return at ?
            {
                at,
                projectId: app.id,
                sentence: `It looks for problems in ${app.name}`,
            }
        :   null
}

function notStarted(env: QueryEnv, app: App): string | null {
    const trouble = startState(env.db, app.id)?.trouble
    return trouble ? notStarting(trouble) : null
}

function drawnFor(env: QueryEnv, app: App): string | null {
    if (app.picture) return null
    const state = startState(env.db, app.id)
    if (state?.trouble) return null
    if (state?.unseen === 'no-page')
        return 'It has no page to open, so there is no picture of it.'
    if (state?.unseen === 'no-browser')
        return `Its picture takes ${browserWanted()} on this computer.`
    return 'Its picture comes once it has been opened.'
}

// A public file or a date still ahead leaves the app answering.
function stops({ detector, kind, evidence }: Finding): boolean {
    const { days } = (evidence ?? {}) as { days?: number }
    return (
        detector !== 'prod/exposed' && !(kind === 'expiry' && (days ?? -1) >= 0)
    )
}

function seenOnline(env: QueryEnv, app: App) {
    const found = env.db
        .query<{ id: string }, [string]>(
            `SELECT id FROM findings WHERE app_id = ? AND watcher = 'prod' AND state = 'open'
               AND severity IN ('critical', 'high') ORDER BY first_seen`,
        )
        .all(app.id)
        .flatMap(({ id }) => getFinding(env.db, id) ?? [])
    const finding = found.find(stops) ?? found[0]
    return finding ?
            {
                what: whatOf(finding, getChange(env.db, finding.id)),
                stops: stops(finding),
            }
        :   null
}

function broken(env: QueryEnv, app: App): string | null {
    return seenOnline(env, app)?.what ?? null
}

const NOTHING: Partial<Record<ReviewKind, string>> = {
    bugs: 'Looked for bugs and found nothing new, so it waits longer before the next look',
    ideas: 'No new idea came up, so it waits longer before looking again',
}

const emptyLook = (env: QueryEnv, app: App): string | null =>
    kindsFor(app.focus)
        .filter((kind) => foundNothing(env.db, app.id, kind))
        .map((kind) => NOTHING[kind])
        .find(Boolean) ?? null

const partHold = (env: QueryEnv, app: App): Later | null => {
    if (kindsFor(app.focus).length === 0) return null
    const until = shareBackAt(env.db, app.id, env.ctx.now())
    return until ? { will: 'later', hold: 'part', until, reason: '' } : null
}

function restingLine(env: QueryEnv, outlook: Outlook, app: App): string {
    if (!outlook.running)
        return env.ctx.dry ?
                'Nothing is worked on in a dry run'
            :   `Nobody looks after it while ${BRAND} is stopped`
    const away = outlook.reach(app.id)
    if (away) return holdWords(env, outlook, away)
    const queue = queueOf(env, outlook, app)
    const first = runs(queue)
    if (first) return `Next: ${first.what}`
    if (waitsFor(queue, 'sign-in')) return `Waits until you ${outlook.signIn}`
    if (waitsFor(queue, 'sandbox'))
        return `Waits until ${outlook.separation?.waits}`
    const held = soonest(holdsOf(queue)) ?? partHold(env, app)
    if (held)
        return holdWords(
            env,
            outlook,
            held,
            queue.find(({ next }) => next === held)?.what,
        )
    if (kindsFor(app.focus).length > 0) {
        if (!outlook.ai.connected) return `Waits until you ${outlook.signIn}`
        const stopped = aiHold(env)
        if (stopped) return holdWords(env, outlook, stopped)
    }
    if (!looked(env, app.id))
        return getMeta(env.db, SCANS_WAITING_KEY) ?
                'Not looked at yet: this computer is busy'
            :   'Not looked at yet, the first look is coming'
    const found = env.db
        .query(
            "SELECT 1 FROM findings WHERE app_id = ? AND state = 'open' AND hold = 0 LIMIT 1",
        )
        .get(app.id)
    if (found) return 'Nothing it can do by itself right now'
    return emptyLook(env, app) ?? 'Nothing to do right now'
}

const RUNS_DRY = new Set([
    'Nothing to do right now',
    'Nothing it can do by itself right now',
])

function saysOf(
    env: QueryEnv,
    outlook: Outlook,
    app: App,
    now: NowItem | null,
    look: string | undefined,
): string | null {
    const time = env.ctx.now().getTime()
    if (isGloballyPaused(env.db)) return 'It goes on once you resume.'
    if (app.paused)
        return app.pausedAt ?
                `Paused by you ${whenIn(env).since(app.pausedAt, time)}.`
            :   'Paused by you.'
    if (!app.focus) return null
    const lost = now ? null : lostLine(env, outlook, app)
    if (lost) return lost
    if (!outlook.running)
        return env.ctx.dry ?
                'Nothing is worked on in a dry run.'
            :   `It goes on once ${BRAND} is started.`
    if (now) return ended(now.what)
    const trouble = notStarted(env, app) ?? broken(env, app)
    if (trouble) return ended(trouble)
    const line = restingLine(env, outlook, app)
    if (!look || !RUNS_DRY.has(line)) return ended(line)
    return Date.parse(look) - time < MINUTE ?
            'It looks for problems again in a moment.'
        :   `Resting. It looks for problems again ${whenIn(env).at(look, time)}.`
}

function lostLine(env: QueryEnv, outlook: Outlook, app: App): string | null {
    const lost = outlook.reach(app.id)
    if (lost?.hold === 'gone') return lost.reason
    if (lost?.hold !== 'unreachable') return null
    if (env.ctx.dry) return `${lost.reason} Nothing is sent in a dry run.`
    const again =
        outlook.running && lost.until ?
            whenIn(env).at(lost.until, env.ctx.now().getTime())
        :   `once ${BRAND} is running`
    return `${lost.reason} Nothing is sent; it tries again ${again}.`
}

const NOTED = {
    renamed:
        'The main version of your app got a new name online; the agent follows it.',
    rewritten:
        'The history of your app online was rewritten; the agent works on what is there now.',
}

export const OWN_WAITING =
    'Your own copy has work that is not online yet; the agent works on what is online.'

async function notesOf(
    env: QueryEnv,
    app: App,
    lagging: Lagging | null,
): Promise<string[]> {
    const state = onlineState(env.db, app.id)
    const recent =
        state?.notedAt
        && env.ctx.now().getTime() - Date.parse(state.notedAt) < 3 * DAY
    // Out of reach, what is online cannot be compared with the folder.
    const waiting =
        !state?.problem
        && lagging?.hindrance !== 'own-work'
        && (await ownWorkWaiting(env.db, env.ctx, app))
    const gone = folderGone(env.db, app.id)
    return [
        ...(gone && !gone.stops ?
            [
                'Its folder is no longer on this computer. The work goes on from what is online: put the folder back, or remove the app if you are done with it.',
            ]
        :   []),
        ...(waiting ? [OWN_WAITING] : []),
        ...(recent && state.note ? [NOTED[state.note]] : []),
        ...(noScanner(env.db, app.id) ? [NO_SCANNER] : []),
        ...(noSecretScanner(env.db, app.id) ? [NO_SECRET_SCANNER] : []),
    ]
}

function goneLine(env: QueryEnv, app: App): string | null {
    const gone = folderGone(env.db, app.id)
    return gone && env.ctx.now().getTime() - Date.parse(gone.since) < 3 * DAY ?
            'Its folder is no longer on this computer. Put it back, or remove the app'
        :   null
}

function cardOf(
    env: QueryEnv,
    outlook: Outlook,
    app: App,
    now: NowItem | null,
    needs: Pick<NeedsYou, 'type' | 'noticed'>[],
    suggestions: number,
): ProjectCard {
    const [first] = needs
    const state: AppState =
        isPausedNow(env, app) ? 'paused'
        : !app.focus ? 'new'
        : now ? 'working'
        : first ? 'calling'
        : 'resting'
    const calling = (): string => {
        const asks =
            needs.length > 1 ? `${needs.length} things need you`
            : first?.type === 'question' ? 'Has a question for you'
            : first?.type === 'ready' ? 'A change is ready for you'
            : first?.noticed ? 'Saw something broken'
            : 'Something needs your decision'
        const queue = queueOf(env, outlook, app)
        const held = runs(queue) ? null : soonest(holdsOf(queue))
        return held && (isDaily(held) || held.hold === 'part') ?
                `${asks}. ${holdWords(env, outlook, held)}`
            :   asks
    }
    const wrong =
        lostLine(env, outlook, app)
        ?? (state === 'resting' ?
            (notStarted(env, app) ?? broken(env, app) ?? goneLine(env, app))
        :   null)
    const line =
        state === 'paused' ? 'Paused by you'
        : state === 'new' ? 'Choose what to do with this app'
        : state === 'working' ? (now?.what ?? '')
        : (wrong
            ?? (state === 'calling' ? calling() : (
                restingLine(env, outlook, app)
            )))
    const url = addressOf(env.db, app)
    return {
        id: app.id,
        name: app.name,
        url,
        picture: pictureUrl(app.picture),
        focus: app.focus ?? null,
        freedom: outlook.freedomOf(app),
        state,
        line,
        suggestions,
        quiet: state === 'resting' && !wrong,
        checked: url ? (triedOf(env.db, app.id)?.ok ?? null) : null,
    }
}

type Stop = {
    reason: StoppedBecause | null
    // A daily number or amount holds some change, whether or not others can go on.
    daily: { app: App; held: Later } | null
    part: { app: App; held: Later } | null
    runnable: boolean
    signIn: boolean
    unlooked: boolean
    away: { app: App; held: Later } | null
    gone: App | null
}

function dailyOf(env: QueryEnv, outlook: Outlook, apps: App[]): Stop['daily'] {
    const held = apps.flatMap((app) => {
        const first = soonest(
            holdsOf(queueOf(env, outlook, app)).filter(isDaily),
        )
        return first ? [{ app, held: first }] : []
    })
    const first = soonest(
        (held.some((one) => !isItsOwn(one.held)) ?
            held.filter((one) => !isItsOwn(one.held))
        :   held
        ).map((one) => one.held),
    )
    return held.find((one) => one.held === first) ?? null
}

function dailyWords(
    env: QueryEnv,
    outlook: Outlook,
    { app, held }: NonNullable<Stop['daily']>,
): string {
    const words = holdWords(env, outlook, held)
    return (
        held.hold === 'changes' ? words.replace(/^It /, `${app.name} `)
        : held.hold === 'turn' ?
            `${app.name} waits for its turn, ${goesOn(env, held.until)}`
        :   words
    )
}

function stopOf(
    env: QueryEnv,
    outlook: Outlook,
    apps: App[],
    now: NowItem[],
    looks: Map<string, string>,
): Stop {
    const started = apps.filter((app) => app.focus)
    const awake = started.filter((app) => !isPausedNow(env, app))
    const queue = awake.flatMap((app) => queueOf(env, outlook, app))
    const parts = awake.flatMap((app) => {
        const held =
            soonest(
                holdsOf(queueOf(env, outlook, app)).filter(
                    ({ hold }) => hold === 'part',
                ),
            ) ?? partHold(env, app)
        return held ? [{ app, held }] : []
    })
    const found = {
        part: parts[0] ?? null,
        daily: dailyOf(env, outlook, awake),
        runnable: runs(queue) !== undefined,
        signIn: waitsFor(queue, 'sign-in'),
        gone: awake.find((app) => folderGone(env.db, app.id)?.stops) ?? null,
        unlooked: awake.some((app) => !looked(env, app.id)),
        away:
            awake.flatMap((app) => {
                const held = outlook.reach(app.id)
                return held ? [{ app, held }] : []
            })[0] ?? null,
    }
    const time = env.ctx.now().toISOString()
    const idle = now.length === 0 && !found.runnable
    const reason: StoppedBecause | null =
        started.length === 0 ? 'no-app'
        : awake.length === 0 ? 'paused'
        : outlook.separation ? 'blocked'
        : !outlook.ai.connected ? 'no-ai'
        : aiHold(env) ? 'limit'
        : idle && (found.daily || found.part) ? 'spent'
        : (
            idle
            && getMeta(env.db, SCANS_WAITING_KEY)
            && awake.some((app) => (looks.get(app.id) ?? '~') <= time)
        ) ?
            'busy'
        :   null
    return { reason, ...found }
}

const folderWords = (app: App): string =>
    `the folder of ${app.name} is no longer on this computer`

function statusSentence(
    env: QueryEnv,
    outlook: Outlook,
    stop: Stop,
    now: NowItem[],
): string {
    const { engine, ai } = outlook
    if (!outlook.running)
        return `${BRAND} is not running, so nothing is being done`
    if (stop.reason === 'no-app') return 'Choose an app to start'
    if (stop.reason === 'paused')
        return now.length > 0 ?
                'Paused by you. Your last order is being carried out'
            :   'Paused by you'
    if (stop.reason === 'blocked')
        return `No change can be made yet: ${outlook.separation?.now}`
    if (now.length > 0) {
        const apps = new Set(now.map((item) => item.projectId)).size
        const working = `Working on ${count(apps, 'app', 'apps')}`
        if (stop.signIn) return `${working}; ${outlook.signIn} for the rest`
        if (stop.daily?.held.hold === 'tries')
            return `${working}; today's tries are used up for the rest`
        if (stop.daily?.held.hold === 'money')
            return `${working}; today's amount for ${engine} is spent for the rest`
        return working
    }
    if (stop.reason === 'no-ai') {
        const how =
            ai.installed ?
                outlook.signIn
            :   `install ${engine} and ${outlook.signIn}`
        return `${how[0]?.toUpperCase()}${how.slice(1)}: until then only what needs no AI is done`
    }
    if (stop.reason === 'limit' || stop.reason === 'spent') {
        const held = aiHold(env)
        if (held) return holdWords(env, outlook, held)
        if (stop.daily) return dailyWords(env, outlook, stop.daily)
        if (stop.part)
            return `${stop.part.app.name} used its part of the week, ${goesOn(env, stop.part.held.until)}`
    }
    if (stop.reason === 'busy')
        return stop.unlooked ?
                'This computer is busy, so the first look waits a little'
            :   'This computer is busy, so the next look waits a little'
    if (stop.gone) return `Running, ${folderWords(stop.gone)}`
    if (stop.runnable) return 'Running, the next change starts shortly'
    if (stop.away)
        return stop.away.held.hold === 'copying' ?
                `Running, ${stop.away.app.name} is being copied for its first look`
            :   `Running, ${stop.away.app.name} could not be reached online`
    if (stop.unlooked) return 'Running, the first look is coming'
    return 'Running, nothing to do right now'
}

function statusOf(
    env: QueryEnv,
    outlook: Outlook,
    apps: App[],
    looks: Map<string, string>,
): Status {
    const now = nowItems(env)
    const stop = stopOf(env, outlook, apps, now, looks)
    const limit = aiHold(env)
    const busy = new Set(now.map((item) => item.projectId))
    const upcoming = apps
        .filter((app) => !busy.has(app.id))
        .flatMap((app) => nextOf(env, outlook, app, looks) ?? [])
    const next =
        !outlook.running ? null
        : stop.reason === 'limit' && limit?.until ?
            {
                at: limit.until,
                projectId: null,
                sentence: `${outlook.engine} goes on`,
            }
        :   (upcoming.toSorted((a, b) =>
                (a.at ?? '').localeCompare(b.at ?? ''),
            )[0] ?? null)
    const dry = env.ctx.dry === true
    const running = outlook.running
    const paused = isGloballyPaused(env.db)
    const sentence = statusSentence(env, outlook, stop, now)
    return {
        ...headlineOf(
            {
                dry,
                running,
                paused,
                reason: stop.reason,
                sentence,
                until: limit?.until ?? null,
                held:
                    stop.gone ? capital(folderWords(stop.gone))
                    : stop.daily && !isItsOwn(stop.daily.held) ?
                        dailyWords(env, outlook, stop.daily)
                    :   null,
                next,
                ai: outlook.ai,
                engine: outlook.engine,
                spare: outlook.spare,
                separation: outlook.separation,
                startWith: startWith(env),
            },
            whenIn(env),
            env.ctx.now().getTime(),
        ),
        dry,
        running,
        paused,
        sentence,
        now,
        next,
        stoppedBecause: stop.reason,
        folderGone: stop.gone !== null,
    }
}

export async function workAhead(
    env: QueryEnv,
): Promise<{ busy: boolean; nextAt: string | null }> {
    const [outlook, { looks, asked }] = await Promise.all([
        loadOutlook(env),
        nextLooks(env),
    ])
    const { now, next, running } = statusOf(
        env,
        outlook,
        listApps(env.db),
        looks,
    )
    const busy =
        now.length > 0
        || env.runner?.looking?.() === true
        || runningAgents(env.db).some((run) =>
            env.runner?.working().includes(run.appId ?? ''),
        )
    if (!running || isGloballyPaused(env.db)) return { busy, nextAt: null }
    const at = env.ctx.now().toISOString()
    // Still watching what just went online, or about to take the next change.
    const watching = env.db
        .query(
            "SELECT 1 FROM findings f JOIN apps a ON a.id = f.app_id WHERE f.watch = 'open' AND a.paused = 0",
        )
        .get()
    const looksNow = asked.some((id) => !outlook.reach(id))
    if (watching || looksNow || (next && next.at === null))
        return { busy, nextAt: at }
    const retry = env.db
        .query<{ at: string | null }, [string]>(
            'SELECT min(retry_at) AS at FROM changes WHERE retry_at > ?',
        )
        .get(at)?.at
    const times = [next?.at, retry].filter((t): t is string => Boolean(t))
    return { busy, nextAt: times.toSorted()[0] ?? null }
}

const iso = (at: number): string => new Date(at).toISOString()

const installedAt = (env: QueryEnv): number | null => {
    const at = env.db
        .query<{ at: string | null }, []>(
            'SELECT min(at) AS at FROM (SELECT min(added_at) AS at FROM apps UNION ALL SELECT min(ts) FROM events)',
        )
        .get()?.at
    return at ? Date.parse(at) : null
}

function visit(env: QueryEnv): string {
    const now = env.ctx.now().getTime()
    const seen = Date.parse(getMeta(env.db, 'visit_seen') ?? '')
    let since = getMeta(env.db, 'visit_since')
    if (Number.isNaN(seen) || !since)
        since = iso(Math.max(now - FIRST_VISIT, installedAt(env) ?? now))
    else if (now - seen > VISIT_GAP) since = iso(seen)
    else if (now - seen < MINUTE) return since
    setMeta(env.db, 'visit_since', since)
    setMeta(env.db, 'visit_seen', iso(now))
    return since
}

// Read without counting as a visit, unlike `homeOf`.
export async function needsOf(env: QueryEnv): Promise<NeedsYou[]> {
    const asked = askedOf(env, await loadOutlook(env))
    return asked
        .filter((each) => !each.extra)
        .map(({ extra: _extra, group: _group, ...need }) => ({
            ...need,
            same: [],
        }))
}

export async function homeOf(env: QueryEnv): Promise<Home> {
    const [outlook, { looks }] = await Promise.all([
        loadOutlook(env),
        nextLooks(env),
    ])
    const apps = listApps(env.db)
    const status = statusOf(env, outlook, apps, looks)
    const everything = askedOf(env, outlook)
    const asked = everything.filter((each) => !each.extra)
    const since = visit(env)
    return {
        now: env.ctx.now().toISOString(),
        status,
        ai: outlook.ai,
        triesADay: outlook.triesADay,
        needsYou: oncePerGroup(asked),
        apps: apps.map((app) =>
            cardOf(
                env,
                outlook,
                app,
                status.now.find((item) => item.projectId === app.id) ?? null,
                asked.filter((item) => item.projectId === app.id),
                everything.filter(
                    (item) => item.extra && item.projectId === app.id,
                ).length,
            ),
        ),
        done: doneSince(
            env,
            outlook,
            since,
            null,
            new Set(
                apps.flatMap((app) =>
                    queueOf(env, outlook, app).map(({ id }) => id),
                ),
            ),
        ),
        doneSince: since,
        startWith: startWith(env),
    }
}

function keepsOf(env: QueryEnv, app: App): (string | null)[] {
    const waiting = findingsWhere(
        env,
        `f.state IN ('open', 'proposed', 'merged', 'gave_up', 'needs_you') AND instr(f.subject, '${PAST}') = 0`,
        app.id,
    ).flatMap((finding) => heldOf(env.db, app, finding))
    return (app.rules ?? []).map((rule) => {
        const furthest = new Map<string, string>()
        for (const { name, to = '' } of waiting.filter((h) => h.rule === rule))
            if (compareVersions(to, furthest.get(name) ?? '') >= 0)
                furthest.set(name, to)
        const names = [...furthest].map((held) => held.join(' ').trim())
        return names.length === 0 ?
                null
            :   `Holds back ${names.length < 3 ? names.join(' and ') : `${names.slice(0, 2).join(', ')} and ${names.length - 2} more`}.`
    })
}

function folderOf(
    env: QueryEnv,
    app: App,
    { hindrance }: Lagging,
): Project['folder'] {
    const lacks = 'The folder on this computer does not have the latest changes'
    return hindrance ?
            {
                sentence: `${lacks}. ${HINDERED[hindrance]}`,
                words: wordsFor(app, env.home),
            }
        :   { sentence: `${lacks} yet.`, words: null }
}

function unprovenOf(env: QueryEnv, app: App): Project['unproven'] {
    if (hasOwnChecks(env.db, app.id) !== false) return null
    const start = startState(env.db, app.id)
    const [asked] = findingsWhere(
        env,
        `f.state IN ('open', 'queued', 'fixing', 'proposed', 'needs_you', 'gave_up') AND f.kind = 'request' AND f.title = '${ASK_CHECKS}'`,
        app.id,
    )
    return {
        opens: !start?.trouble && !start?.unseen,
        ask: ASK_CHECKS,
        asked: asked?.id ?? null,
    }
}

export async function projectOf(env: QueryEnv, id: string): Promise<Project> {
    const app = requireProject(env, id)
    const [outlook, { looks }] = await Promise.all([
        loadOutlook(env),
        nextLooks(env),
    ])
    const [now = null] = nowItems(env, app.id)
    const everywhere = askedOf(env, outlook)
    const own = everywhere.filter((each) => each.projectId === app.id)
    const [ideas, needsYou] = [true, false].map((extra) =>
        own
            .filter((each) => each.extra === extra)
            .map((each) => needOf(each, everywhere)),
    ) as [NeedsYou[], NeedsYou[]]
    const coming = queueOf(env, outlook, app).filter(
        ({ id: each }) => !ideas.some((i) => i.changeId === each),
    )
    const lagging = await laggingOf(env, app)
    const seen = seenOnline(env, app)
    return {
        ...cardOf(env, outlook, app, now, needsYou, ideas.length),
        pages: pagesOf(env.home, app.picture, addressOf(env.db, app)),
        tried: triedOf(env.db, app.id),
        says: saysOf(env, outlook, app, now, looks.get(app.id)),
        rules: app.rules ?? [],
        ruleKeeps: keepsOf(env, app),
        unproven: unprovenOf(env, app),
        pausedAt: app.pausedAt ?? null,
        startedAt: app.startedAt ?? null,
        needsYou,
        ideas,
        now,
        coming: coming.map((queued) =>
            summaryOf(env, getFinding(env.db, queued.id) as Finding, outlook),
        ),
        needsSetting: startState(env.db, app.id)?.trouble?.setting ?? null,
        drawn: drawnFor(env, app),
        notes: await notesOf(env, app, lagging),
        trouble:
            lostLine(env, outlook, app)
            ?? (startState(env.db, app.id)?.trouble?.setting ?
                null
            :   (notStarted(env, app) ?? (seen?.stops ? seen.what : null))),
        risk: seen && !seen.stops ? seen.what : null,
        folder: lagging && folderOf(env, app, lagging),
        settings: Object.keys(settingsOf(env.home, app.id)),
        done: doneSince(
            env,
            outlook,
            '',
            app.id,
            new Set(coming.map((queued) => queued.id)),
        ),
        next: nextOf(env, outlook, app, looks),
    }
}
