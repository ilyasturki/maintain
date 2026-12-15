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

export type WatcherStatus = {
    watcher: Watcher
    lastRun: string | null
    nextRun: string | null
    lastError: string | null
}

export type Forecast = {
    mode: Mode | null
    mergeAlone: number
    waitForYou: number
    onlyReported: number
}

export type AppDetail = AppSummary & {
    policy: Policy
    watchers: WatcherStatus[]
    forecast: Forecast
}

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

export type AppsResponse = { apps: AppSummary[] }
export type AppResponse = { app: AppDetail }
export type FindingsResponse = { findings: FindingSummary[] }
export type FindingResponse = { finding: FindingDetail }
export type EventsResponse = { events: EventRecord[]; next: number | null }

export type InboxItem = FindingSummary & {
    idea: boolean
    proofs: Proof[]
    files: number
    costUsd: number | null
    doneAt: string | null
}

export type AttentionRow = {
    key: string
    appId: string
    tier: Tier
    severity: Severity
    title: string
    findingIds: string[]
    fixable: boolean
    intent: Intent | null
    production: number
}

export type DaemonState = { running: boolean; nextPassSeconds: number | null }

export type InboxResponse = {
    count: number
    proposed: InboxItem[]
    needsYou: InboxItem[]
    attention: AttentionRow[]
    done: InboxItem[]
    apps: { total: number; quiet: number }
    rest: { findings: number; apps: number }
    daemon: DaemonState
    footer: {
        lastScan: string | null
        nextScan: string | null
        spendToday: number
        paused: boolean
    }
}

export type ActionOutcome = {
    ran: boolean
    status: 'done' | 'skipped' | 'needs_you' | 'started' | 'queued'
    reason: string | null
    nextPassSeconds?: number | null
}

export type ActionResponse = FindingResponse & { outcome: ActionOutcome }

export type FileDiff = {
    path: string
    added: number
    removed: number
    patch: string
}

export type DiffResponse = {
    available: boolean
    reason: string | null
    files: FileDiff[]
}

export type ActionBody = { reason?: string; mode?: string; tier?: string }
export type PauseResponse = { paused: boolean }
export type ErrorResponse = { error: string }

export type FindingFilters = {
    app?: string
    state?: FindingState | 'active' | 'all'
    watcher?: Watcher
    severity?: Severity
}
