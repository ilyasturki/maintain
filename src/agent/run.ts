import type { Ctx } from '../core/ctx.ts'
import { claudeEngine } from './claude.ts'
import type { DoneEvent, Engine, RunRequest } from './engine.ts'

export type AgentResult<T> = {
    ok: boolean
    structured: T | null
    costUsd: number
    sessionId: string | null
    permissionDenials: unknown[]
    limited: boolean
    limitResetAt: string | null
    error: string | null
    raw: string
    done: DoneEvent
}

export async function runAgent<T>(
    ctx: Ctx,
    request: RunRequest,
    engine: Engine = claudeEngine(ctx),
): Promise<AgentResult<T>> {
    let limited = false
    let limitResetAt: string | null = null
    let done: DoneEvent | null = null
    for await (const event of engine.run(request)) {
        request.onEvent?.(event)
        if (event.type === 'started' && event.sessionId)
            request.onSession?.(event.sessionId)
        if (event.type === 'limit' && event.reached) {
            limited = true
            limitResetAt = event.resetsAt
        } else if (event.type === 'done') done = event
    }
    if (!done) throw new Error('the agent ended without an answer')
    return {
        ok: done.ok,
        structured: done.ok ? (done.answer as T) : null,
        costUsd: done.costUsd ?? 0,
        sessionId: done.sessionId,
        permissionDenials: done.denials,
        limited: limited && !done.ok,
        limitResetAt,
        error: done.error,
        raw: done.raw,
        done,
    }
}

export function render(
    template: string,
    values: Record<string, string>,
): string {
    return template.replace(
        /\{\{(\w+)\}\}/g,
        (_, key: string) => values[key] ?? '',
    )
}
