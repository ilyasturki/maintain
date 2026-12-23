import type { Ctx } from '../core/ctx.ts'
import type { Db } from '../core/db.ts'
import type { Engine } from '../agent/engine.ts'
import type { Detector } from '../core/detector.ts'

export type FixEnv = {
    db: Db
    ctx: Ctx
    home: string
    configDir: string
    detectors: Detector[]
    claudeBin?: string
    sleep?: (ms: number) => Promise<void>
    checksDeadlineMs?: number
    checksPollMs?: number
    agentTimeoutMs?: number
    projectRoot?: string
    sandbox?: boolean
    allowUnsandboxed?: boolean
    signal?: AbortSignal
    engine?: Engine
    browser?: string | null
    // Someone pressed a button and waits: a place that did not answer is asked again at once.
    pressed?: boolean
}

export class FixError extends Error {
    constructor(
        message: string,
        readonly ending?: { failure: string; failureNext?: string },
    ) {
        super(message)
    }
}

export const CI_ENV = {
    CI: '1',
    GIT_TERMINAL_PROMPT: '0',
    NO_COLOR: '1',
}
