import type {
    Actor,
    FindingState,
    Fix,
    How,
    Intent,
    Json,
    Mode,
    Outcome,
    Policy,
    Severity,
    Stack,
    Tier,
    Watcher,
} from '../core/types.ts'

export type {
    Actor,
    FindingState,
    Fix,
    How,
    Intent,
    Json,
    Mode,
    Outcome,
    Policy,
    Severity,
    Stack,
    Tier,
    Watcher,
}

export type Recipe = {
    commands: string[][]
    allowedPaths: string[]
    network?: boolean
}

export type Disabled = { watchers: Watcher[]; detectors: string[] }

export type SeverityCounts = Record<Severity, number>

export type AppSummary = {
    id: string
    name: string
    path: string
    remote: string | null
    defaultBranch: string
    stacks: Stack[]
    tier: Tier
    tierReasons: string[]
    mode: Mode | null
    paused: boolean
    addedAt: string
    openFindings: SeverityCounts
    lastScan: string | null
    configError: string | null
    disabled: Disabled
    prodWatched: boolean
}

export type HealthCheck = {
    id: string
    label: string
    ok: boolean
    required: boolean
    detail: string
    fix: string | null
}

export type HealthResponse = { ok: boolean; checks: HealthCheck[] }

export type FindingSummary = {
    id: string
    appId: string
    watcher: Watcher
    detector: string
    kind: string
    subject: string
    severity: Severity
    title: string
    detail: string
    evidence: Json
    fix: Fix
    recipe: Recipe | null
    state: FindingState
    intent: Intent | null
    firstSeen: string
    lastSeen: string
    resolvedAt: string | null
    attempts: number
    branch: string | null
    prUrl: string | null
    mergedSha: string | null
    hold: boolean
    intentReason: string | null
    mergedAt: string | null
    mergedAlone: boolean
    watch: 'open' | 'green' | 'red' | 'none' | null
    dismissReason: string | null
    dismissUntil: string | null
}

export type EventRecord = {
    id: number
    ts: string
    appId: string | null
    findingId: string | null
    actor: Actor
    action: string
    detail: Json
    findingTitle: string | null
}

export type Proof = {
    name: string
    ok: boolean
    detail: string
    durationMs: number
    level?: 'amber' | 'not-run'
}

export type DiffSummary = {
    files: { path: string; added: number; removed: number }[]
    total: { added: number; removed: number }
}

export type AttemptRecord = {
    id: number
    findingId: string
    n: number
    startedAt: string
    finishedAt: string | null
    outcome: Outcome | null
    how: How
    baseSha: string | null
    headSha: string | null
    branch: string | null
    prUrl: string | null
    costUsd: number | null
    agentSession: string | null
    proofs: Proof[]
    diff: DiffSummary | null
    error: string | null
}

export type FindingDetail = FindingSummary & {
    events: EventRecord[]
    attemptLog: AttemptRecord[]
}

export type StatusResponse = {
    version: string
    paused: boolean
    apps: AppSummary[]
    openFindings: SeverityCounts
    disabled: Disabled
}

export type DaemonState = { running: boolean; nextPassSeconds: number | null }

export type ActionOutcome = {
    ran: boolean
    status: 'done' | 'skipped' | 'needs_you' | 'started' | 'queued'
    reason: string | null
    nextPassSeconds?: number | null
}

export type FindingFilters = {
    app?: string
    state?: FindingState | 'active' | 'all'
    watcher?: Watcher
    severity?: Severity
}
