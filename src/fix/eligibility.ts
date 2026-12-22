import type { Db } from '../core/db.ts'
import { getChange, openQuestion } from '../core/changes.ts'
import type { Finding } from '../core/finding.ts'
import { laneRank } from '../core/focus.ts'
import { isGloballyPaused } from '../core/meta.ts'
import type { FixLimits } from '../core/policy.ts'
import type { App } from '../core/registry.ts'
import type { ReviewSettings } from '../core/settings.ts'
import type { Policy } from '../core/types.ts'
import { ANY_OWN_CHANGE, tierDefaults } from '../core/policy-defaults.ts'
import { allowedBy } from '../detectors/ci/bot-pr-gates.ts'

export { tierDefaults }

export type Eligibility =
    { ok: true; budgetUsd: number } | { ok: false; reason: string }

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

function count(db: Db, sql: string, ...params: string[]): number {
    return db.query<{ n: number }, string[]>(sql).get(...params)?.n ?? 0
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

const no = (reason: string): Eligibility => ({ ok: false, reason })

export function checkEligibility(
    db: Db,
    now: Date,
    app: App,
    finding: Finding,
    policy: Policy,
    limits: FixLimits,
    force: boolean,
    review?: ReviewSettings,
    promisedUsd = 0,
): Eligibility {
    const paused = isPaused(db, app.id)
    if (paused) return no(paused)
    if (openQuestion(db, finding.id)) return no('it waits for your answer')
    const accepted = getChange(db, finding.id).acceptedAt !== null
    if (policy.mode === 'report' && !accepted)
        return no('the policy mode is report')
    if (
        !['deterministic', 'agent', 'feature', 'merge-pr'].includes(finding.fix)
    )
        return no(`the finding's fix is ${finding.fix}`)
    if (finding.fix === 'deterministic' && !finding.recipe)
        return no('a deterministic finding without a recipe')
    if (finding.fix === 'merge-pr' && allowedBy(policy) === 'report')
        return no('bot pull requests are set to report only')
    const startable = ['open', 'queued', 'needs_you', 'gave_up']
    if (!startable.includes(finding.state))
        return no(`a ${finding.state} finding cannot be fixed now`)
    if (!force) {
        if (!accepted && laneRank(app.focus ?? 'maintain', finding) === null)
            return no(
                `${finding.fix === 'feature' ? 'something new' : 'this kind of work'} waits for the owner to ask`,
            )
        if (finding.state !== 'open' && finding.state !== 'queued')
            return no(`a ${finding.state} finding waits for the fix intent`)
        if (finding.hold)
            return no(
                'a rejected or undone fix is not retried without the fix intent',
            )
        if (finding.attempts >= policy.maxAttempts)
            return no(
                `${finding.attempts} attempts made, the limit is ${policy.maxAttempts}`,
            )
        const last = db
            .query<{ at: string | null }, [string]>(
                "SELECT MAX(finished_at) AS at FROM attempts WHERE finding_id = ? AND outcome NOT IN ('parked', 'question')",
            )
            .get(finding.id)?.at
        if (
            last
            && now.getTime() - Date.parse(last) < limits.backoffMinutes * 60_000
        )
            return no(
                `the last attempt ended less than ${limits.backoffMinutes} minutes ago`,
            )
        const since = new Date(now.getTime() - DAY_MS).toISOString()
        const fixes = count(
            db,
            `SELECT COUNT(*) AS n FROM attempts a JOIN findings f ON f.id = a.finding_id
             WHERE f.app_id = ? AND a.started_at > ? AND a.outcome IN ('merged', 'proposed')`,
            app.id,
            since,
        )
        if (!accepted && fixes >= policy.maxFixesPerDay)
            return no(
                `${fixes} fixes in 24 hours, the limit is ${policy.maxFixesPerDay}`,
            )
        const attempts = count(
            db,
            `SELECT COUNT(*) AS n FROM attempts WHERE started_at > ? AND (outcome IS NULL OR outcome != 'parked')`,
            since,
        )
        if (attempts >= limits.dailyAttempts)
            return no(
                `${attempts} attempts in 24 hours, the limit is ${limits.dailyAttempts}`,
            )
    }
    const spent = spentToday(db, now)
    const left = limits.dailyBudgetUsd - spent - promisedUsd
    if ((finding.fix === 'agent' || finding.fix === 'feature') && left <= 0)
        return no(
            `the daily agent budget of ${limits.dailyBudgetUsd} $ is spent`,
        )
    return {
        ok: true,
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
