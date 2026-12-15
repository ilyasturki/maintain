import type { Tier } from '../core/types.ts'

export const JOB_KINDS = ['check', 'agent'] as const
export type JobKind = (typeof JOB_KINDS)[number]

export type JobBase = {
    name: string
    source: 'global' | 'repo'
    file: string
    dir: string
    hash: string
    every: number
    apps: string[] | null
    tier: Tier | null
}

export type CheckJob = JobBase & {
    kind: 'check'
    run: string[]
    cwd: 'repo' | 'none'
    timeoutMs: number
    network: boolean
    fix: string[] | null
    fixPaths: string[]
}

export type AgentJob = JobBase & {
    kind: 'agent'
    prompt: string
    paths: string[]
    budgetUsdPerRun: number
    model: string
}

export type Job = CheckJob | AgentJob

export const MAX_FINDINGS_PER_RUN = 20
export const MAX_OUTPUT_BYTES = 1_000_000
export const MAX_AGENT_ITEMS = 10
export const MAX_SEVERITY = 'high'
export const STRIKES = 3
export const MIN_AGENT_EVERY_MS = 24 * 60 * 60 * 1000

export type JobStatus =
    'running' | 'green' | 'findings' | 'ok' | 'broken' | 'limited' | 'refused'

export type JobState = {
    job: string
    appId: string
    lastRun: string | null
    lastStatus: JobStatus | null
    lastReason: string | null
    lastFound: number | null
    failures: number
    disabled: boolean
}
