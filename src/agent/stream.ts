import type { Ctx, ExecOptions, ExecResult } from '../core/ctx.ts'
import type { DoneEvent, RunRequest } from './engine.ts'

export type SourceEnv = Record<string, string | undefined>

export const DONE: DoneEvent = {
    type: 'done',
    ok: false,
    answer: null,
    costUsd: null,
    tokens: null,
    sessionId: null,
    denials: [],
    error: null,
    raw: '',
}

export function allowedEnv(
    source: SourceEnv,
    names: readonly string[],
): Record<string, string> {
    const env: Record<string, string> = {}
    for (const key of names) {
        const value = source[key]
        if (value !== undefined) env[key] = value
    }
    return env
}

export async function* execLines(
    ctx: Ctx,
    cmd: string,
    args: string[],
    options: ExecOptions,
): AsyncGenerator<string, ExecResult> {
    const lines: string[] = []
    let wake: () => void = Boolean
    let result: ExecResult | null = null
    let failure: { error: unknown } | null = null
    void ctx
        .exec(cmd, args, {
            ...options,
            onLine: (line) => {
                lines.push(line)
                wake()
            },
        })
        .then(
            (value) => void (result = value),
            (error) => void (failure = { error }),
        )
        .then(() => wake())
    while (true) {
        const line = lines.shift()
        if (line !== undefined) {
            yield line
            continue
        }
        if (result) return result
        if (failure) throw (failure as { error: unknown }).error
        await new Promise<void>((resolve) => void (wake = resolve))
    }
}

export function parseLine<T>(line: string): T | null {
    if (!line.startsWith('{')) return null
    try {
        return JSON.parse(line) as T
    } catch {
        return null
    }
}

export function stopped(
    request: RunRequest,
    result: ExecResult,
): string | null {
    if (result.missing) return `${result.missing} is not installed`
    if (request.signal?.aborted) return 'the agent was stopped'
    if (result.timedOut)
        return `the agent did not finish within ${Math.max(1, Math.round(request.timeoutMs / 1000))} s and was stopped`
    return null
}

export const LIMIT =
    /usage limit|session limit|rate.?limit|limit reached|hit your .*limit|too many requests|\b429\b|overloaded/i
