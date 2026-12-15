import type { Ctx } from '../core/ctx.ts'
import type { Db } from '../core/db.ts'
import { ConfigError } from '../core/errors.ts'
import { getFinding } from '../core/finding.ts'
import { isGloballyPaused } from '../core/meta.ts'
import { resolvePolicy } from '../core/policy.ts'
import { listApps } from '../core/registry.ts'
import { SEVERITIES } from '../core/types.ts'
import { type AttemptResult, attemptFix, parkedUntil } from './attempt.ts'
import type { FixEnv } from './env.ts'
import { type IntentResult, processIntent } from './intents.ts'
import { type WatchResult, watchMerged } from './watch.ts'

export type QueueOptions = Omit<FixEnv, 'ctx' | 'db'> & { db: Db; max?: number }

export type QueueResult = {
    watched: WatchResult[]
    intents: IntentResult[]
    attempts: AttemptResult[]
    parkedUntil: string | null
    unchosen: string[]
}

const rank = (s: string): number =>
    SEVERITIES.indexOf(s as (typeof SEVERITIES)[number])

export function nextCandidates(db: Db, skipApps: string[] = []): string[] {
    return db
        .query<{ id: string; severity: string; app_id: string }, []>(
            `SELECT id, severity, app_id FROM findings
             WHERE state = 'open' AND hold = 0 AND intent IS NULL AND watcher != 'review' AND NOT (watcher = 'jobs' AND kind = 'agent') AND fix IN ('deterministic', 'agent', 'merge-pr')
             ORDER BY (fix = 'merge-pr' AND json_extract(evidence, '$.action') = 'close') DESC, first_seen, id`,
        )
        .all()
        .filter((r) => !skipApps.includes(r.app_id))
        .toSorted((a, b) => rank(a.severity) - rank(b.severity))
        .map((r) => r.id)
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
    if (isGloballyPaused(env.db)) return result
    result.watched = await watchMerged(env)
    const pending = env.db
        .query<{ id: string }, []>(
            'SELECT id FROM findings WHERE intent IS NOT NULL ORDER BY first_seen, id',
        )
        .all()
    for (const row of pending) {
        try {
            result.intents.push(await processIntent(env, row.id))
        } catch (error) {
            result.intents.push({
                findingId: row.id,
                intent: 'unknown',
                status: 'skipped',
                reason: error instanceof Error ? error.message : String(error),
            })
        }
    }
    const unchosen: string[] = []
    for (const app of listApps(env.db)) {
        try {
            const { modeChosen } = await resolvePolicy(ctx, app, env.configDir)
            if (!modeChosen) unchosen.push(app.id)
        } catch (error) {
            if (!(error instanceof ConfigError)) throw error
        }
    }
    result.unchosen = unchosen.filter((id) =>
        env.db
            .query(
                "SELECT 1 FROM findings WHERE app_id = ? AND state = 'open' AND fix IN ('deterministic', 'agent', 'merge-pr') LIMIT 1",
            )
            .get(id),
    )
    let started = 0
    for (const id of nextCandidates(env.db, unchosen)) {
        if (opts.max !== undefined && started >= opts.max) break
        if (isGloballyPaused(env.db)) break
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
