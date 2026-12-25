import { join } from 'node:path'
import { appendFileSync, mkdirSync } from '../core/disk.ts'
import { activeAi, recordAllowance, shareOf } from '../core/allowance.ts'
import type { Db } from '../core/db.ts'
import type { FixEnv } from '../fix/env.ts'
import { readSoon } from './allowance.ts'
import type { EngineId, RunRequest, Tokens } from './engine.ts'
import { narrator } from './narrate.ts'
import { type AgentResult, runAgent } from './run.ts'
import { chosenEngine, noteOutcome } from './select.ts'

export type RunStatus = 'running' | 'done' | 'failed' | 'limited' | 'stopped'

export type AgentRunRow = {
    id: number
    appId: string | null
    changeId: string | null
    purpose: string
    engine: EngineId
    model: string
    startedAt: string
    endedAt: string | null
    status: RunStatus
    inputTokens: number | null
    outputTokens: number | null
    cachedTokens: number | null
    costUsd: number | null
    sessionId: string | null
    weekShare: number | null
    resumeAt: string | null
    rawPath: string | null
    error: string | null
}

const ROW = `id, app_id AS appId, change_id AS changeId, purpose, engine, model,
    started_at AS startedAt, ended_at AS endedAt, status, input_tokens AS inputTokens,
    output_tokens AS outputTokens, cached_tokens AS cachedTokens, cost_usd AS costUsd,
    session_id AS sessionId, week_share AS weekShare, resume_at AS resumeAt,
    raw_path AS rawPath, error`

export function agentRunsOf(db: Db, changeId: string): AgentRunRow[] {
    return db
        .query<AgentRunRow, [string]>(
            `SELECT ${ROW} FROM agent_runs WHERE change_id = ? ORDER BY id`,
        )
        .all(changeId)
}

export function runningAgents(db: Db): AgentRunRow[] {
    return db
        .query<AgentRunRow, []>(
            `SELECT ${ROW} FROM agent_runs WHERE status = 'running' ORDER BY id`,
        )
        .all()
}

export type RunSubject = {
    appId: string
    changeId?: string | null
    purpose: string
}

export function startAgentRun(
    db: Db,
    subject: RunSubject & { engine: EngineId; model: string; at: string },
): number {
    const { lastInsertRowid } = db
        .query(
            `INSERT INTO agent_runs (app_id, change_id, purpose, engine, model, started_at)
             VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .run(
            subject.appId,
            subject.changeId ?? null,
            subject.purpose,
            subject.engine,
            subject.model,
            subject.at,
        )
    return Number(lastInsertRowid)
}

export function endAgentRun(
    db: Db,
    id: number,
    end: {
        at: string
        status: Exclude<RunStatus, 'running'>
        tokens?: Tokens | null
        costUsd?: number | null
        sessionId?: string | null
        resumeAt?: string | null
        error?: string | null
    },
): void {
    db.query(
        `UPDATE agent_runs SET ended_at = ?, status = ?, input_tokens = ?, output_tokens = ?,
            cached_tokens = ?, cost_usd = ?, session_id = ?, resume_at = ?, error = ? WHERE id = ?`,
    ).run(
        end.at,
        end.status,
        end.tokens?.input ?? null,
        end.tokens?.output ?? null,
        end.tokens?.cached ?? null,
        end.costUsd ?? null,
        end.sessionId ?? null,
        end.resumeAt ?? null,
        end.error ?? null,
        id,
    )
}

export const RAW_CAP = 2_000_000

export const rawPathOf = (home: string, id: number): string =>
    join(home, 'runs', `${id}.jsonl`)

function rawLog(path: string): (line: string) => void {
    mkdirSync(join(path, '..'), { recursive: true, mode: 0o700 })
    let size = 0
    return (line) => {
        if (size >= RAW_CAP) return
        const text =
            size + line.length < RAW_CAP ? `${line}\n` : '{"cut":true}\n'
        size = text.startsWith(line) ? size + text.length : RAW_CAP
        appendFileSync(path, text, { mode: 0o600 })
    }
}

const startedSession = (db: Db, id: number): string | null =>
    db
        .query<{ sessionId: string | null }, [number]>(
            'SELECT session_id AS sessionId FROM agent_runs WHERE id = ?',
        )
        .get(id)?.sessionId ?? null

export async function runRecorded<T>(
    env: FixEnv,
    subject: RunSubject,
    request: RunRequest,
): Promise<AgentResult<T>> {
    const { db, ctx } = env
    const engine = await chosenEngine(env)
    readSoon(env, 60_000)
    const id = startAgentRun(db, {
        ...subject,
        engine: engine.id,
        model: engine.model?.(request.model) ?? request.model,
        at: ctx.now().toISOString(),
    })
    const now = (): string => ctx.now().toISOString()
    const began = ctx.now().getTime()
    // What a run that says no cost, stopped or killed, counts for: its time's part of its cap.
    const atLeast = (): number =>
        request.budgetUsd
        * Math.min(1, (ctx.now().getTime() - began) / request.timeoutMs)
    const rawPath = rawPathOf(env.home, id)
    const live = narrator(env, {
        appId: subject.appId,
        changeId: subject.changeId ?? null,
        runId: id,
    })
    try {
        const keep = rawLog(rawPath)
        const onRaw = (line: string): void => {
            keep(line)
            db.query('UPDATE agent_runs SET cost_usd = ? WHERE id = ?').run(
                atLeast(),
                id,
            )
        }
        db.query('UPDATE agent_runs SET raw_path = ? WHERE id = ?').run(
            rawPath,
            id,
        )
        const result = await runAgent<T>(
            ctx,
            {
                ...(env.signal ? { signal: env.signal } : {}),
                ...request,
                onRaw,
                onEvent(event) {
                    if (
                        event.type === 'limit'
                        && event.window
                        && event.usedPercent !== null
                    )
                        recordAllowance(db, {
                            engine: engine.id,
                            span: event.window,
                            usedPercent: event.usedPercent,
                            spentUsd: null,
                            resetsAt: event.resetsAt,
                            readAt: now(),
                        })
                    live.hear(event)
                    request.onEvent?.(event)
                },
                onSession(sessionId) {
                    db.query(
                        'UPDATE agent_runs SET session_id = ? WHERE id = ?',
                    ).run(sessionId, id)
                    request.onSession?.(sessionId)
                },
            },
            engine,
        )
        const costUsd = result.done.costUsd ?? atLeast()
        endAgentRun(db, id, {
            at: now(),
            status:
                result.ok ? 'done'
                : result.limited ? 'limited'
                : env.signal?.aborted ? 'stopped'
                : 'failed',
            tokens: result.done.tokens,
            costUsd,
            sessionId: result.sessionId ?? startedSession(db, id),
            resumeAt: result.limitResetAt,
            error: result.error,
        })
        if (activeAi(db)?.billing === 'plan')
            db.query('UPDATE agent_runs SET week_share = ? WHERE id = ?').run(
                shareOf(db, engine.id, costUsd),
                id,
            )
        readSoon(env, 0)
        await noteOutcome(db, engine, {
            ok: result.ok,
            failure: result.done.failure,
        })
        return { ...result, costUsd }
    } catch (error) {
        endAgentRun(db, id, {
            at: now(),
            status: 'failed',
            costUsd: atLeast(),
            error: error instanceof Error ? error.message : String(error),
        })
        throw error
    } finally {
        live.close()
    }
}
