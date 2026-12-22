import type { JsonSchema } from './schema.ts'

export const ENGINES = ['claude', 'codex'] as const
export type EngineId = (typeof ENGINES)[number]

export const ACCESSES = ['read', 'edit', 'shell'] as const
export type Access = (typeof ACCESSES)[number]

export type RunRequest = {
    cwd: string
    prompt: string
    schema: JsonSchema
    access: Access
    model: string
    budgetUsd: number
    timeoutMs: number
    network?: boolean
    resume?: string
    bin?: string
    graceMs?: number
    signal?: AbortSignal
}

export type Tokens = { input: number; output: number; cached: number }

export type LimitWindow = 'short' | 'week'

export type DoneEvent = {
    type: 'done'
    ok: boolean
    answer: unknown
    costUsd: number | null
    tokens: Tokens | null
    sessionId: string | null
    denials: unknown[]
    error: string | null
    raw: string
}

export type EngineEvent =
    | { type: 'started'; sessionId: string | null }
    | { type: 'say'; text: string }
    | { type: 'tool'; name: string; target: string | null }
    | { type: 'command'; command: string; exitCode: number | null }
    | {
          type: 'limit'
          reached: boolean
          window: LimitWindow | null
          usedPercent: number | null
          resetsAt: string | null
      }
    | DoneEvent

export type EngineStatus = {
    engine: EngineId
    installed: boolean
    version: string | null
    signedIn: boolean
    account: string | null
    plan: string | null
    billing: 'plan' | 'key' | null
    models: string[]
    expiresAt: string | null
    problem: { sentence: string; command: string | null } | null
}

export type Engine = {
    id: EngineId
    // The stream always ends with exactly one `done`.
    run(request: RunRequest): AsyncIterable<EngineEvent>
    status(): Promise<EngineStatus>
}
