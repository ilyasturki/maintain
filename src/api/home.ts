import { runningAgents } from '../agent/record.ts'
import { foundNothing, kindsFor } from '../review/schedule.ts'
import type { ReviewKind } from '../review/types.ts'
import { aiStop } from '../core/allowance.ts'
import { BRAND } from '../core/brand.ts'
import { getChange, openQuestion } from '../core/changes.ts'
import { UserError } from '../core/errors.ts'
import { type Finding, getFinding } from '../core/finding.ts'
import { getMeta, isGloballyPaused, setMeta } from '../core/meta.ts'
import { type App, listApps } from '../core/registry.ts'
import { SCANS_WAITING_KEY } from '../daemon/runner.ts'
import { dueRows } from '../daemon/scan-phase.ts'
import { DETECTORS } from '../detectors/index.ts'
import { nextCandidates } from '../fix/queue.ts'
import { aiOf, engineName } from './ai.ts'
import {
    costShareOf,
    failureFor,
    isIdea,
    isWorkedOn,
    pictureUrl,
    shownState,
    summaryOf,
    toQuestion,
} from './change.ts'
import { daemonState } from './now.ts'
import type {
    Ai,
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
import type { QueryEnv } from './queries.ts'
import { purposeWords, whatOf, whyOf } from './sentences.ts'

const MINUTE = 60_000
const DAY = 24 * 60 * MINUTE
const VISIT_GAP = 30 * MINUTE
const FIRST_VISIT = 7 * DAY
const COMING = 20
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
        "f.state IN ('queued', 'fixing') OR f.intent IN ('approve', 'undo')",
        appId,
    ).flatMap((finding): NowItem[] => {
        if (!isWorkedOn(env, finding.appId)) return []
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

const NEEDS_ORDER: NeedsYou['type'][] = ['question', 'ready', 'failure', 'idea']

function needsYouOf(env: QueryEnv, app: App | null = null): NeedsYou[] {
    const focusOf = new Map(listApps(env.db).map((a) => [a.id, a.focus]))
    return findingsWhere(
        env,
        "f.state IN ('proposed', 'needs_you') OR (f.state = 'open' AND f.fix = 'feature')",
        app?.id ?? null,
    )
        .flatMap((finding): NeedsYou[] => {
            if (finding.intent) return []
            const change = getChange(env.db, finding.id)
            const question = openQuestion(env.db, finding.id)
            const type: NeedsYou['type'] | null =
                finding.state === 'proposed' ? 'ready'
                : finding.state === 'needs_you' ?
                    question ? 'question'
                    :   'failure'
                : (
                    isIdea(finding, change)
                    && focusOf.get(finding.appId) === 'build'
                ) ?
                    'idea'
                :   null
            if (!type) return []
            const summary = summaryOf(env, finding)
            return [
                {
                    type,
                    projectId: finding.appId,
                    changeId: finding.id,
                    what: whatOf(finding, change),
                    why: whyOf(finding, change),
                    since: question?.askedAt ?? summary.at,
                    question: type === 'question' ? toQuestion(question) : null,
                    failure: failureFor(
                        env,
                        finding,
                        change,
                        shownState(env, finding),
                    ),
                    costShare: costShareOf(env.db, finding.id),
                },
            ]
        })
        .toSorted(
            (a, b) =>
                NEEDS_ORDER.indexOf(a.type) - NEEDS_ORDER.indexOf(b.type)
                || a.since.localeCompare(b.since),
        )
}

function doneSince(
    env: QueryEnv,
    since: string,
    appId: string | null = null,
): ChangeSummary[] {
    return findingsWhere(
        env,
        `(f.state IN ('merged', 'resolved') AND f.merged_sha IS NOT NULL)
         OR f.state IN ('reverted', 'gave_up')
         OR (f.state = 'open' AND f.intent IS NULL AND (f.attempts > 0
             OR EXISTS (SELECT 1 FROM changes c WHERE c.id = f.id AND c.undone_at IS NOT NULL)))`,
        appId,
    )
        .map((finding) => summaryOf(env, finding))
        .filter(
            (change) =>
                ['online', 'undone', 'tried', 'failed'].includes(change.state)
                && change.at >= since,
        )
        .toSorted((a, b) => b.at.localeCompare(a.at))
        .slice(0, DONE)
}

function comingOf(env: QueryEnv, app: App): ChangeSummary[] {
    if (!app.focus) return []
    return nextCandidates(env.db, { app: app.id })
        .slice(0, COMING)
        .map((id) => summaryOf(env, getFinding(env.db, id) as Finding))
}

async function nextLooks(env: QueryEnv): Promise<Map<string, string>> {
    const looks = new Map<string, string>()
    const now = env.ctx.now().toISOString()
    const { rows } = await dueRows(env.db, env.ctx, env.configDir, DETECTORS)
    for (const { appId, nextRun } of rows) {
        if (!nextRun) continue
        const at = nextRun < now ? now : nextRun
        const known = looks.get(appId)
        if (!known || at < known) looks.set(appId, at)
    }
    return looks
}

const isPausedNow = (env: QueryEnv, app: App): boolean =>
    app.paused || isGloballyPaused(env.db)

function nextOf(
    env: QueryEnv,
    app: App,
    looks: Map<string, string>,
    ai: Ai,
): NextItem | null {
    if (!app.focus || isPausedNow(env, app) || !daemonState(env).running)
        return null
    const aiWorks = ai.connected && !aiStop(env.db, env.ctx.now())
    const first = comingOf(env, app).find(
        (change) =>
            !change.failure
            && (aiWorks
                || !['agent', 'feature'].includes(
                    getFinding(env.db, change.id)?.fix ?? '',
                )),
    )
    if (first)
        return {
            at: null,
            projectId: app.id,
            sentence: `Next for ${app.name}: ${first.what}`,
        }
    const at = looks.get(app.id)
    return at ?
            {
                at,
                projectId: app.id,
                sentence: `Look over ${app.name} again`,
            }
        :   null
}

function broken(env: QueryEnv, app: App): string | null {
    const row = env.db
        .query<{ id: string }, [string]>(
            `SELECT id FROM findings WHERE app_id = ? AND watcher = 'prod' AND state = 'open'
               AND severity IN ('critical', 'high') ORDER BY first_seen LIMIT 1`,
        )
        .get(app.id)
    const finding = row && getFinding(env.db, row.id)
    return finding ? whatOf(finding, getChange(env.db, finding.id)) : null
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

function cardOf(
    env: QueryEnv,
    app: App,
    now: NowItem | null,
    needs: NeedsYou[],
): ProjectCard {
    const [first] = needs
    const state: AppState =
        isPausedNow(env, app) ? 'paused'
        : !app.focus ? 'new'
        : now ? 'working'
        : first ? 'calling'
        : 'resting'
    const calling = (): string =>
        needs.length > 1 ? `${needs.length} things need you`
        : first?.type === 'question' ? 'Has a question for you'
        : first?.type === 'ready' ? 'A change is ready for you'
        : first?.type === 'idea' ? 'Has an idea for you'
        : 'Something needs your decision'
    const line =
        state === 'paused' ? 'Paused by you'
        : state === 'new' ? 'Choose what to do with this app'
        : state === 'working' ? (now?.what ?? '')
        : state === 'calling' ? calling()
        : (broken(env, app)
            ?? (daemonState(env).running ?
                (emptyLook(env, app) ?? 'Nothing to do right now')
            :   `Nobody looks after it while ${BRAND} is stopped`))
    return {
        id: app.id,
        name: app.name,
        url: app.url ?? null,
        picture: pictureUrl(app.picture),
        focus: app.focus ?? null,
        freedom: app.freedom ?? 'ask',
        state,
        line,
    }
}

function stopReason(env: QueryEnv, apps: App[], ai: Ai): StoppedBecause | null {
    const started = apps.filter((app) => app.focus)
    if (started.length === 0) return 'no-app'
    if (started.every((app) => isPausedNow(env, app))) return 'paused'
    if (!ai.connected) return 'no-ai'
    if (aiStop(env.db, env.ctx.now())) return 'limit'
    if (getMeta(env.db, SCANS_WAITING_KEY)) return 'busy'
    return null
}

function statusSentence(
    env: QueryEnv,
    reason: StoppedBecause | null,
    now: NowItem[],
    ai: Ai,
    sandboxed: boolean,
): string {
    const engine = engineName(ai.engine)
    if (!daemonState(env).running)
        return `${BRAND} is not running, so nothing is being done`
    if (reason === 'no-app') return 'Choose an app to start'
    if (reason === 'paused') return 'Paused by you'
    if (!sandboxed)
        return 'No change can be made yet: install bubblewrap, which keeps the work away from your files'
    if (now.length > 0) {
        const apps = new Set(now.map((item) => item.projectId)).size
        return `Working on ${count(apps, 'app', 'apps')}`
    }
    if (reason === 'no-ai')
        return `${engine} is not connected, so only what needs no AI is done`
    if (reason === 'limit') {
        const stop = aiStop(env.db, env.ctx.now())
        if (stop?.reason === 'daily')
            return `${engine} reached today’s ${ai.dailyUsd} $ limit for your key, so it goes on tomorrow`
        return stop?.reason === 'share' ?
                `${engine} reached the ${ai.stopAtPercent}% you allow, so it waits for the next week`
            :   `${engine} reached its limit, so it waits until it can go on`
    }
    if (reason === 'busy')
        return 'This computer is busy, so the next look waits a little'
    return 'Running, nothing to do right now'
}

function statusOf(
    env: QueryEnv,
    apps: App[],
    ai: Ai,
    sandboxed: boolean,
    looks: Map<string, string>,
): Status {
    const { running } = daemonState(env)
    const now = nowItems(env)
    const stoppedBecause = stopReason(env, apps, ai)
    const stop = aiStop(env.db, env.ctx.now())
    const upcoming = apps.flatMap((app) => nextOf(env, app, looks, ai) ?? [])
    const next =
        !running ? null
        : stoppedBecause === 'limit' && stop ?
            {
                at: stop.until,
                projectId: null,
                sentence: `${engineName(ai.engine)} goes on`,
            }
        :   (upcoming.toSorted((a, b) =>
                (a.at ?? '').localeCompare(b.at ?? ''),
            )[0] ?? null)
    return {
        running,
        sentence: statusSentence(env, stoppedBecause, now, ai, sandboxed),
        now,
        next,
        stoppedBecause,
    }
}

export async function workAhead(
    env: QueryEnv,
): Promise<{ busy: boolean; nextAt: string | null }> {
    const [{ ai, sandboxed }, looks] = await Promise.all([
        aiOf(env),
        nextLooks(env),
    ])
    const { now, next, running } = statusOf(
        env,
        listApps(env.db),
        ai,
        sandboxed,
        looks,
    )
    const busy =
        now.length > 0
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
    if (watching || (next && next.at === null)) return { busy, nextAt: at }
    const retry = env.db
        .query<{ at: string | null }, [string]>(
            'SELECT min(retry_at) AS at FROM changes WHERE retry_at > ?',
        )
        .get(at)?.at
    const times = [next?.at, retry].filter((t): t is string => Boolean(t))
    return { busy, nextAt: times.toSorted()[0] ?? null }
}

const iso = (at: number): string => new Date(at).toISOString()

function visit(env: QueryEnv): string {
    const now = env.ctx.now().getTime()
    const seen = Date.parse(getMeta(env.db, 'visit_seen') ?? '')
    let since = getMeta(env.db, 'visit_since')
    if (Number.isNaN(seen) || !since) since = iso(now - FIRST_VISIT)
    else if (now - seen > VISIT_GAP) since = iso(seen)
    else if (now - seen < MINUTE) return since
    setMeta(env.db, 'visit_since', since)
    setMeta(env.db, 'visit_seen', iso(now))
    return since
}

export async function homeOf(env: QueryEnv): Promise<Home> {
    const [{ ai, sandboxed }, looks] = await Promise.all([
        aiOf(env),
        nextLooks(env),
    ])
    const apps = listApps(env.db)
    const status = statusOf(env, apps, ai, sandboxed, looks)
    const needsYou = needsYouOf(env)
    const since = visit(env)
    return {
        now: env.ctx.now().toISOString(),
        status,
        ai,
        needsYou,
        apps: apps.map((app) =>
            cardOf(
                env,
                app,
                status.now.find((item) => item.projectId === app.id) ?? null,
                needsYou.filter((item) => item.projectId === app.id),
            ),
        ),
        done: doneSince(env, since),
        doneSince: since,
    }
}

export async function projectOf(env: QueryEnv, id: string): Promise<Project> {
    const app = requireProject(env, id)
    const [{ ai }, looks] = await Promise.all([aiOf(env), nextLooks(env)])
    const [now = null] = nowItems(env, app.id)
    const needsYou = needsYouOf(env, app)
    return {
        ...cardOf(env, app, now, needsYou),
        rules: app.rules ?? [],
        pausedAt: app.pausedAt ?? null,
        startedAt: app.startedAt ?? null,
        needsYou,
        now,
        coming: comingOf(env, app),
        done: doneSince(env, '', app.id),
        next: nextOf(env, app, looks, ai),
    }
}
