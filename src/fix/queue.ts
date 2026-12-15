import type { Ctx } from '../core/ctx.ts'
import type { Db } from '../core/db.ts'
import { isGloballyPaused } from '../core/meta.ts'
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
}

const rank = (s: string): number =>
    SEVERITIES.indexOf(s as (typeof SEVERITIES)[number])

export function nextCandidates(db: Db): string[] {
    return db
        .query<{ id: string; severity: string }, []>(
            `SELECT id, severity FROM findings
             WHERE state = 'open' AND hold = 0 AND intent IS NULL AND watcher != 'review' AND fix IN ('deterministic', 'agent')
             ORDER BY first_seen, id`,
        )
        .all()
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
    let started = 0
    for (const id of nextCandidates(env.db)) {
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
        if (attempt.status === 'parked') break
    }
    result.parkedUntil = parkedUntil(env)
    return result
}
