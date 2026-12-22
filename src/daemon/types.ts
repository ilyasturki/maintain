import type { Ctx } from '../core/ctx.ts'
import type { Db } from '../core/db.ts'
import type { Detector } from '../core/detector.ts'
import type { FixEnv } from '../fix/env.ts'

export type TickEnv = {
    db: Db
    ctx: Ctx
    home: string
    configDir: string
    detectors: Detector[]
    stop(): boolean
    load(): { load1: number; cpus: number }
    app?: string
    // The owner asked for a look: what is only scheduled is run too.
    lookNow?: boolean
    fix?: Partial<FixEnv>
}

export const fixEnvOf = (env: TickEnv): FixEnv => ({
    db: env.db,
    ctx: env.ctx,
    home: env.home,
    configDir: env.configDir,
    detectors: env.detectors,
    claudeBin: process.env.MAINTAIN_CLAUDE_BIN,
    ...env.fix,
})

export type PhaseReport = {
    name: string
    skipped: string | null
    did: string[]
    error: string | null
}

export type Phase = {
    name: string
    run(env: TickEnv): Promise<Omit<PhaseReport, 'name' | 'skipped' | 'error'>>
}

export type TickReport =
    | { status: 'locked' }
    | { status: 'busy'; load1: number; cpus: number }
    | { status: 'ran'; phases: PhaseReport[]; cleaned: number }
