import type { JsonSchema } from './schema.ts'

export const ENGINES = ['claude', 'codex'] as const
export type EngineId = (typeof ENGINES)[number]

export const ACCESSES = ['read', 'edit', 'shell'] as const
export type Access = (typeof ACCESSES)[number]

export type Hands = {
    url: string
    keyEnv: string
    key: string
    tools: string[]
}

export type RunRequest = {
    cwd: string
    prompt: string
    schema: JsonSchema
    access: Access
    model: string
    budgetUsd: number
    timeoutMs: number
    network?: boolean
    // Set exactly when `access` is 'shell'; `cwd` is then an empty folder kept for the whole change.
    hands?: Hands
    resume?: string
    onEvent?: (event: EngineEvent) => void
    bin?: string
    graceMs?: number
    signal?: AbortSignal
    onRaw?: (line: string) => void
    // Called as soon as the session exists, so a run that is cut can go on.
    onSession?: (sessionId: string) => void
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
    failure?: 'no-session' | 'signed-out'
}

export type WindowReading = {
    window: LimitWindow
    usedPercent: number
    resetsAt: string | null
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
    note?: string | null
    problem: { sentence: string; command: string | null } | null
}

export type Engine = {
    id: EngineId
    // Its key was given to maintain, not to the program itself.
    givenKey?: boolean
    // Its maker no longer takes the key or sign-in it ran with.
    refused?(): Promise<void>
    // What the engine calls a model asked for by its Claude name.
    model?(name: string): string
    // The stream always ends with exactly one `done`.
    run(request: RunRequest): AsyncIterable<EngineEvent>
    status(): Promise<EngineStatus>
    allowance?(): Promise<WindowReading[]>
}

// The engines report our own run tool without its exit code: its answer ends with it.
export function ranCommand(command: string, answer: string): EngineEvent[] {
    const exitCode = /\[exit code (\d+)\]\s*$/.exec(answer)?.[1]
    return exitCode === undefined ?
            []
        :   [{ type: 'command', command, exitCode: Number(exitCode) }]
}
