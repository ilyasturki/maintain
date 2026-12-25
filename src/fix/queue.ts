import type { Ctx } from '../core/ctx.ts'
import { CHECKS_DETECTOR } from '../core/checks.ts'
import type { Db } from '../core/db.ts'
import { type Finding, getFinding } from '../core/finding.ts'
import { folderGone, watchFolder } from '../core/folder.ts'
import { laneRank } from '../core/focus.ts'
import { isGloballyPaused } from '../core/meta.ts'
import { waitsToRetry } from '../core/online.ts'
import { listApps } from '../core/registry.ts'
import { type Focus, SEVERITIES } from '../core/types.ts'
import { HAS_YES } from '../core/yes.ts'
import { type AttemptResult, attemptFix, parkedUntil } from './attempt.ts'
import type { FixEnv } from './env.ts'
import { type IntentResult, processIntent } from './intents.ts'
import { type WatchResult, watchMerged } from './watch.ts'

export type QueueOptions = Omit<FixEnv, 'ctx' | 'db'> & {
    db: Db
    max?: number
    app?: string
}

export type QueueResult = {
    watched: WatchResult[]
    intents: IntentResult[]
    attempts: AttemptResult[]
    parkedUntil: string | null
    unchosen: string[]
}

const severityRank = (s: string): number =>
    SEVERITIES.indexOf(s as (typeof SEVERITIES)[number])

type Candidate = Pick<Finding, 'watcher' | 'detector' | 'kind' | 'fix'> & {
    id: string
    severity: string
    appId: string
    asked: string | null
    acceptedAt: string | null
    unblockedAt: string | null
    focus: Focus | null
    intent: string | null
}

const ASKED = 0
const UNBLOCKED = 1
const CHECKS = 2
const JOB = 3

function turn(row: Candidate): number | null {
    if (!row.focus) return null
    if (
        row.intent === 'fix'
        || row.asked !== null
        || (row.acceptedAt && !row.unblockedAt)
    )
        return ASKED
    if (row.unblockedAt) return UNBLOCKED
    if (row.detector === CHECKS_DETECTOR) return CHECKS
    const lane = laneRank(row.focus, row)
    return lane === null ? null : JOB + lane
}

export function nextCandidates(
    db: Db,
    // `orders` adds what the owner asked to try again, which the queue takes as an intent.
    options: { skipApps?: string[]; app?: string; orders?: boolean } = {},
): string[] {
    return db
        .query<Candidate, [string | null, string | null]>(
            `SELECT f.id, f.severity, f.app_id AS appId, f.watcher, f.detector, f.kind, f.fix,
                c.asked, c.accepted_at AS acceptedAt, c.unblocked_at AS unblockedAt, a.focus, f.intent
             FROM findings f JOIN apps a ON a.id = f.app_id LEFT JOIN changes c ON c.id = f.id
             WHERE (f.state = 'open' AND f.hold = 0 AND f.intent IS NULL
                    ${options.orders ? "OR f.intent = 'fix'" : ''})
               AND f.fix IN ('deterministic', 'agent', 'merge-pr', 'feature')
               AND (? IS NULL OR f.app_id = ?)
             ORDER BY (f.fix = 'merge-pr' AND json_extract(f.evidence, '$.action') = 'close') DESC,
                COALESCE(c.accepted_at, f.first_seen), f.id`,
        )
        .all(options.app ?? null, options.app ?? null)
        .filter((row) => !options.skipApps?.includes(row.appId))
        .flatMap((row) => {
            const at = turn(row)
            return at === null ? [] : [{ ...row, at }]
        })
        .toSorted(
            (a, b) =>
                a.at - b.at
                || severityRank(a.severity) - severityRank(b.severity),
        )
        .map((row) => row.id)
}

export async function processQueue(
    ctx: Ctx,
    opts: QueueOptions,
): Promise<QueueResult> {
    const env: FixEnv = { ...opts, ctx }
    const result: QueueResult = {
        watched: [],
        intents: [],
        attempts: [],
        parkedUntil: null,
        unchosen: [],
    }
    for (const app of listApps(env.db))
        if (!opts.app || app.id === opts.app)
            watchFolder(env.db, env.home, app, ctx.now())
    // While paused, only what the owner ordered is carried out.
    const paused = isGloballyPaused(env.db)
    if (!paused) result.watched = await watchMerged(env, opts.app)
    const pending = env.db
        .query<
            { id: string; appId: string; builds: number },
            [string | null, string | null]
        >(
            `SELECT id, app_id AS appId,
                intent = 'fix' OR (intent = 'approve' AND fix = 'feature' AND state != 'proposed') AS builds
             FROM findings f WHERE intent IS NOT NULL ${paused ? `AND (intent != 'fix' OR ${HAS_YES})` : ''}
             AND (? IS NULL OR app_id = ?) ORDER BY first_seen, id`,
        )
        .all(opts.app ?? null, opts.app ?? null)
    for (const { id, appId, builds } of pending)
        if (!builds || !waitsToRetry(env.db, ctx, appId))
            result.intents.push(await processIntent(env, id))
    if (paused) return result
    const unchosen = listApps(env.db)
        .filter((app) => !app.focus && (!opts.app || app.id === opts.app))
        .map((app) => app.id)
    const stuck = listApps(env.db)
        .map((app) => app.id)
        .filter((id) => folderGone(env.db, id)?.stops)
    result.unchosen = unchosen.filter((id) =>
        env.db
            .query(
                "SELECT 1 FROM findings WHERE app_id = ? AND state = 'open' AND fix IN ('deterministic', 'agent', 'merge-pr') LIMIT 1",
            )
            .get(id),
    )
    let started = 0
    for (const id of nextCandidates(env.db, {
        skipApps: [...unchosen, ...stuck],
        app: opts.app,
    })) {
        if (opts.max !== undefined && started >= opts.max) break
        if (isGloballyPaused(env.db) || env.signal?.aborted) break
        let attempt: AttemptResult
        try {
            attempt = await attemptFix(env, id)
        } catch (error) {
            attempt = {
                findingId: id,
                status: 'error',
                reason: error instanceof Error ? error.message : String(error),
                attempt: null,
            }
        }
        result.attempts.push(attempt)
        if (attempt.status !== 'skipped') started++
        if (
            attempt.status === 'parked'
            && getFinding(env.db, id)?.fix !== 'merge-pr'
        )
            break
    }
    result.parkedUntil = parkedUntil(env)
    return result
}
