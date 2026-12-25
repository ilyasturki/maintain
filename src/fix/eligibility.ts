import { isKept, needsReading } from './judge.ts'
import { aiStop, shareBackAt } from '../core/allowance.ts'
import { waitsForChecks } from '../core/checks.ts'
import type { Db } from '../core/db.ts'
import { getChange, openQuestion } from '../core/changes.ts'
import { type Finding, getFinding } from '../core/finding.ts'
import { folderGone } from '../core/folder.ts'
import { onlineState } from '../core/online.ts'
import { laneRank } from '../core/focus.ts'
import { isGloballyPaused } from '../core/meta.ts'
import type { FixLimits } from '../core/policy.ts'
import { type App, listApps } from '../core/registry.ts'
import type { ReviewSettings } from '../core/settings.ts'
import type { Focus, Policy } from '../core/types.ts'
import { hasYes } from '../core/yes.ts'
import { ANY_OWN_CHANGE, tierDefaults } from '../core/policy-defaults.ts'
import { allowedBy } from '../detectors/ci/bot-pr-gates.ts'

export { tierDefaults }

export type Hold =
    | 'backoff'
    | 'tries'
    | 'turn'
    | 'changes'
    | 'money'
    | 'limit'
    | 'share'
    | 'part'
    | 'unreachable'
    | 'copying'
    | 'gone'
export type WaitFor = 'paused' | 'answer' | 'sandbox' | 'sign-in' | 'checks'

// What the queue will really do next with a change; the sentences read the same answer.
export type Next =
    | { will: 'run'; budgetUsd: number }
    | {
          will: 'later'
          hold: Hold
          until: string | null
          reason: string
          most?: number
      }
    | { will: 'wait'; waitFor: WaitFor; reason: string }
    | { will: 'never'; reason: string }

export type Conditions = {
    force?: boolean
    review?: ReviewSettings
    promisedUsd?: number
    signedIn?: boolean
    sandboxed?: boolean
}

export const usesAi = (finding: Pick<Finding, 'fix'>): boolean =>
    finding.fix === 'agent' || finding.fix === 'feature'

const DAY_MS = 24 * 60 * 60 * 1000

export function isPaused(db: Db, appId: string): string | null {
    if (isGloballyPaused(db)) return 'everything is paused'
    const row = db
        .query<{ paused: number }, [string]>(
            'SELECT paused FROM apps WHERE id = ?',
        )
        .get(appId)
    return row?.paused === 1 ? 'the app is paused' : null
}

export function spentToday(db: Db, now: Date): number {
    const since = new Date(now.getTime() - DAY_MS).toISOString()
    return (
        db
            .query<{ total: number | null }, [string]>(
                'SELECT SUM(cost_usd) AS total FROM attempts WHERE started_at > ?',
            )
            .get(since)?.total ?? 0
    )
}

const leavesTheDay = (startedAt: string): string =>
    new Date(Date.parse(startedAt) + DAY_MS).toISOString()

// The agent's own tries of the last 24 hours, oldest first: what the owner typed is not counted.
function ownTries(
    db: Db,
    now: Date,
    where: string,
    ...params: string[]
): string[] {
    const since = new Date(now.getTime() - DAY_MS).toISOString()
    return db
        .query<{ at: string }, string[]>(
            `SELECT a.started_at AS at FROM attempts a JOIN findings f ON f.id = a.finding_id
             LEFT JOIN changes c ON c.id = f.id
             WHERE a.started_at > ? AND c.asked IS NULL AND ${where} ORDER BY a.started_at`,
        )
        .all(since, ...params)
        .map((row) => row.at)
}

const COUNTED = "(a.outcome IS NULL OR a.outcome != 'parked')"

// One try of the shared day for each other app that had fewer and has work it could start, or was just added and not looked at.
function keptForOthers(db: Db, now: Date, appId: string): number {
    const triesOf = (id: string): number =>
        ownTries(db, now, `f.app_id = ? AND ${COUNTED}`, id).length
    const mine = triesOf(appId)
    if (mine === 0) return 0
    const lately = new Date(now.getTime() - DAY_MS).toISOString()
    const ready = (app: App): boolean =>
        db
            .query<{ id: string }, [string]>(
                `SELECT id FROM findings WHERE app_id = ? AND state = 'open' AND hold = 0
                   AND intent IS NULL AND fix IN ('deterministic', 'agent', 'merge-pr', 'feature')`,
            )
            .all(app.id)
            .some(({ id }) => {
                const finding = getFinding(db, id) as Finding
                const change = getChange(db, id)
                return (
                    change.asked === null
                    && (change.acceptedAt !== null
                        || laneRank(app.focus as Focus, finding) !== null)
                    && !openQuestion(db, id)
                    && !waitsForChecks(db, finding)
                )
            })
    const unseen = (app: App): boolean =>
        (app.startedAt ?? '') > lately
        && !db
            .query('SELECT 1 FROM runs WHERE app_id = ? AND ok = 1 LIMIT 1')
            .get(app.id)
    return listApps(db).filter(
        (app) =>
            app.id !== appId
            && app.focus
            && !app.paused
            && !onlineState(db, app.id)?.problem
            && !folderGone(db, app.id)?.stops
            && triesOf(app.id) < mine
            && (ready(app) || unseen(app)),
    ).length
}

function moneyBackAt(
    db: Db,
    now: Date,
    budgetUsd: number,
    promisedUsd: number,
): string | null {
    const since = new Date(now.getTime() - DAY_MS).toISOString()
    const rows = db
        .query<{ at: string; cost: number }, [string]>(
            `SELECT started_at AS at, cost_usd AS cost FROM attempts
             WHERE started_at > ? AND cost_usd > 0 ORDER BY started_at`,
        )
        .all(since)
    let spent = rows.reduce((total, row) => total + row.cost, 0)
    for (const row of rows) {
        spent -= row.cost
        if (spent + promisedUsd < budgetUsd) return leavesTheDay(row.at)
    }
    return null
}

export function matchesAutoMerge(
    list: string[],
    finding: Pick<Finding, 'watcher' | 'detector' | 'kind' | 'evidence'>,
): boolean {
    if (
        list.includes(ANY_OWN_CHANGE)
        && !finding.detector.startsWith('ci/bot-pr')
    )
        return true
    const evidence = finding.evidence
    const cls =
        (
            evidence
            && typeof evidence === 'object'
            && !Array.isArray(evidence)
            && typeof evidence.class === 'string'
        ) ?
            evidence.class
        :   null
    const keys = [
        finding.detector,
        `${finding.watcher}/${finding.kind}`,
        ...(cls ?
            [`${finding.detector}:${cls}`, `${finding.watcher}/${cls}`]
        :   []),
    ]
    return keys.some((key) => list.includes(key))
}

const never = (reason: string): Next => ({ will: 'never', reason })

const waits = (waitFor: WaitFor, reason: string): Next => ({
    will: 'wait',
    waitFor,
    reason,
})

export function nextStep(
    db: Db,
    now: Date,
    app: App,
    finding: Finding,
    policy: Policy,
    limits: FixLimits,
    conditions: Conditions = {},
): Next {
    const { force = false, review, promisedUsd = 0 } = conditions
    if (!app.focus) return never('no mode chosen yet: `maintain mode`')
    if (
        !['deterministic', 'agent', 'feature', 'merge-pr'].includes(finding.fix)
    )
        return never(`the finding's fix is ${finding.fix}`)
    if (finding.fix === 'deterministic' && !finding.recipe)
        return never('a deterministic finding without a recipe')
    if (finding.fix === 'merge-pr' && allowedBy(policy) === 'report')
        return never('bot pull requests are set to report only')
    const startable = ['open', 'queued', 'needs_you', 'gave_up']
    if (!startable.includes(finding.state))
        return never(`a ${finding.state} finding cannot be fixed now`)
    const change = getChange(db, finding.id)
    const accepted = change.acceptedAt !== null
    if (openQuestion(db, finding.id))
        return waits('answer', 'it waits for your answer')
    if (!force) {
        if (!accepted && laneRank(app.focus, finding) === null)
            return never(
                `${finding.fix === 'feature' ? 'something new' : 'this kind of work'} waits for the owner to ask`,
            )
        if (finding.state !== 'open' && finding.state !== 'queued')
            return never(`a ${finding.state} finding waits for the fix intent`)
        if (finding.hold)
            return never(
                'a rejected or undone fix is not retried without the fix intent',
            )
        if (finding.attempts >= policy.maxAttempts)
            return never(
                `${finding.attempts} attempts made, the limit is ${policy.maxAttempts}`,
            )
    }
    if (isKept(db, app, finding))
        return never('a rule of the owner keeps it as it is')
    const readsRules = needsReading(db, app, finding)
    const paused = isPaused(db, app.id)
    if (paused && !hasYes(db, finding.id)) return waits('paused', paused)
    if (!force && waitsForChecks(db, finding))
        return waits('checks', "the app's own checks must pass first")

    const holds: {
        hold: Hold
        until: string | null
        reason: string
        most?: number
    }[] = []
    if (!force) {
        const last = db
            .query<{ at: string | null }, [string]>(
                "SELECT MAX(finished_at) AS at FROM attempts WHERE finding_id = ? AND outcome NOT IN ('parked', 'question')",
            )
            .get(finding.id)?.at
        const backoffEnd =
            last ? Date.parse(last) + limits.backoffMinutes * 60_000 : 0
        if (now.getTime() < backoffEnd)
            holds.push({
                hold: 'backoff',
                until: new Date(backoffEnd).toISOString(),
                reason: `the last attempt ended less than ${limits.backoffMinutes} minutes ago`,
            })
        if (change.asked === null) {
            const fixes = ownTries(
                db,
                now,
                "f.app_id = ? AND a.outcome IN ('merged', 'proposed')",
                app.id,
            )
            const most = policy.maxFixesPerDay
            if (!accepted && fixes.length >= most) {
                if (most <= 0) return never('no fixes are allowed in a day')
                holds.push({
                    hold: 'changes',
                    most,
                    until: leavesTheDay(fixes[fixes.length - most] as string),
                    reason: `${fixes.length} fixes in 24 hours, the limit is ${most}`,
                })
            }
            const tries = ownTries(db, now, COUNTED)
            const allowed = limits.dailyAttempts
            if (allowed <= 0) return never('no attempts are allowed in a day')
            const kept =
                tries.length < allowed ?
                    Math.min(keptForOthers(db, now, app.id), allowed - 1)
                :   0
            const mine = allowed - kept
            if (tries.length >= mine)
                holds.push({
                    hold: kept > 0 ? 'turn' : 'tries',
                    most: allowed,
                    until: leavesTheDay(tries[tries.length - mine] as string),
                    reason:
                        kept > 0 ?
                            `the last ${kept} attempts of the day are for apps that had fewer`
                        :   `${tries.length} attempts in 24 hours, the limit is ${allowed}`,
                })
        }
    }
    const left = limits.dailyBudgetUsd - spentToday(db, now) - promisedUsd
    if (usesAi(finding) || readsRules) {
        if (left <= 0) {
            if (limits.dailyBudgetUsd <= 0)
                return never('the daily agent budget is 0 $')
            holds.push({
                hold: 'money',
                until: moneyBackAt(db, now, limits.dailyBudgetUsd, promisedUsd),
                reason: `the daily agent budget of ${limits.dailyBudgetUsd} $ is spent`,
            })
        }
        const stop = aiStop(db, now)
        if (stop)
            holds.push({
                hold: stop.reason === 'daily' ? 'money' : stop.reason,
                until: stop.guessed ? null : stop.until,
                reason: `the agent queue is parked until ${stop.until}`,
            })
    }
    const shareBack =
        finding.watcher === 'review' && finding.fix === 'agent' ?
            shareBackAt(db, app.id, now)
        :   null
    if (shareBack)
        holds.push({
            hold: 'part',
            until: shareBack,
            reason: 'this app has used its share of the week',
        })
    if (conditions.sandboxed === false)
        return waits('sandbox', 'bubblewrap cannot be used here')
    if ((usesAi(finding) || readsRules) && conditions.signedIn === false)
        return waits('sign-in', 'the AI is not signed in')
    // The one that ends last decides when the work goes on.
    const [longest] = holds.toSorted((a, b) =>
        (b.until ?? '9').localeCompare(a.until ?? '9'),
    )
    if (longest) return { will: 'later', ...longest }
    return {
        will: 'run',
        budgetUsd: Math.max(
            0,
            Math.min(
                finding.fix === 'feature' && review ?
                    review.budgetUsdPerBuild
                :   policy.budgetUsdPerFix,
                left,
            ),
        ),
    }
}
