export const SEVERITIES = ['critical', 'high', 'medium', 'low', 'info'] as const
export type Severity = (typeof SEVERITIES)[number]

export const WATCHERS = [
    'security',
    'deps',
    'ci',
    'hygiene',
    'review',
    'prod',
    'jobs',
    'release',
] as const
export type Watcher = (typeof WATCHERS)[number]

export const FIXES = [
    'deterministic',
    'agent',
    'feature',
    'merge-pr',
    'manual',
    'none',
] as const
export type Fix = (typeof FIXES)[number]

export const STATES = [
    'open',
    'queued',
    'fixing',
    'proposed',
    'merged',
    'needs_you',
    'gave_up',
    'reverted',
    'dismissed',
    'resolved',
] as const
export type FindingState = (typeof STATES)[number]

export const ACTIVE_STATES = [
    'open',
    'queued',
    'fixing',
    'proposed',
    'needs_you',
    'gave_up',
    'reverted',
] as const satisfies readonly FindingState[]

export const INTENTS = ['approve', 'reject', 'undo', 'fix'] as const
export type Intent = (typeof INTENTS)[number]

export const OUTCOMES = [
    'merged',
    'proposed',
    'failed_gate',
    'agent_failed',
    'parked',
    'question',
    'error',
] as const
export type Outcome = (typeof OUTCOMES)[number]

export const HOWS = ['recipe', 'agent'] as const
export type How = (typeof HOWS)[number]

export const ACTORS = ['watcher', 'runner', 'agent', 'user', 'daemon'] as const
export type Actor = (typeof ACTORS)[number]

export const STACKS = ['bun', 'node', 'nix', 'go', 'rust', 'python'] as const
export type Stack = (typeof STACKS)[number]

export const TIERS = ['prod', 'side', 'archived'] as const
export type Tier = (typeof TIERS)[number]

export const MODES = ['propose', 'auto'] as const
export type Mode = (typeof MODES)[number]

// Old databases and config files still say 'report', which is gone.
export const currentMode = (mode: unknown): unknown =>
    mode === 'report' ? 'propose' : mode

export const FOCUSES = ['maintain', 'fix', 'build'] as const
export type Focus = (typeof FOCUSES)[number]

export const FREEDOMS = ['ask', 'small', 'everything'] as const
export type Freedom = (typeof FREEDOMS)[number]

export type Policy = {
    mode: Mode
    freedom?: Freedom
    autoMerge: string[]
    maxFixesPerDay: number
    maxAttempts: number
    budgetUsdPerFix: number
    agentAutoMerge: boolean
    botAuthors: string[]
    botPrMinAgeHours: number
    botPrs?: BotPrs
}

export const BOT_PRS = ['merge', 'propose', 'report'] as const
export type BotPrs = (typeof BOT_PRS)[number]

export type Json =
    null | boolean | number | string | Json[] | { [key: string]: Json }

export const STEPS = [
    'understanding',
    'changing',
    'checking',
    'waiting',
    'online',
] as const
export type StepName = (typeof STEPS)[number]

export const CHANGE_STATES = [
    'planned',
    'working',
    'question',
    'ready',
    'going-online',
    'online',
    'undoing',
    'failed',
    'undone',
    'refused',
    'tried',
] as const
export type ChangeState = (typeof CHANGE_STATES)[number]

export type Written = {
    title?: string
    body?: string
    what?: string
    ifNo?: string
    advice?: string
}
