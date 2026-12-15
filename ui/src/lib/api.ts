import type {
    ActionBody,
    ActionResponse,
    AppResponse,
    AppsResponse,
    DiffResponse,
    ErrorResponse,
    EventsResponse,
    FindingResponse,
    FindingsResponse,
    HealthResponse,
    InboxResponse,
} from '../../../src/api/types.ts'

export class ApiError extends Error {
    constructor(
        message: string,
        readonly status: number,
    ) {
        super(message)
    }
}

async function send<T>(path: string, init?: RequestInit): Promise<T> {
    const response = await fetch(path, init)
    if (!response.ok) {
        const body = (await response
            .json()
            .catch(() => null)) as ErrorResponse | null
        throw new ApiError(
            body?.error ?? `${path}: ${response.status}`,
            response.status,
        )
    }
    return (await response.json()) as T
}

const post = <T>(path: string, body?: ActionBody) =>
    send<T>(path, {
        method: 'POST',
        headers: { 'x-maintain': '1', 'content-type': 'application/json' },
        body: body ? JSON.stringify(body) : undefined,
    })

export const loadInbox = () => send<InboxResponse>('/api/inbox')
export const loadApps = () => send<AppsResponse>('/api/apps')
export const loadApp = (id: string) =>
    send<AppResponse>(`/api/apps/${encodeURIComponent(id)}`)
export const loadFinding = (id: string) =>
    send<FindingResponse>(`/api/findings/${encodeURIComponent(id)}`)
export const loadAppFindings = (app: string) =>
    send<FindingsResponse>(
        `/api/findings?app=${encodeURIComponent(app)}&state=all`,
    )
export const loadEvents = (query: URLSearchParams) =>
    send<EventsResponse>(`/api/events?${query}`)

export type FindingAction =
    | 'approve'
    | 'reject'
    | 'undo'
    | 'fix'
    | 'dismiss'
    | 'reopen'
    | 'cancel-intent'

export const loadDiff = (id: string) =>
    send<DiffResponse>(`/api/findings/${encodeURIComponent(id)}/diff`)

export const act = (id: string, action: FindingAction, reason?: string) =>
    post<ActionResponse>(
        `/api/findings/${id}/${action}`,
        reason ? { reason } : undefined,
    )
export const setGlobalPause = (paused: boolean) =>
    post<{ paused: boolean }>(paused ? '/api/pause' : '/api/resume')
export const setAppPause = (id: string, paused: boolean) =>
    post<AppResponse>(
        `/api/apps/${encodeURIComponent(id)}/${paused ? 'pause' : 'resume'}`,
    )

export const setAppMode = (id: string, mode: string) =>
    post<AppResponse>(`/api/apps/${encodeURIComponent(id)}/mode`, { mode })

export const setAppTier = (id: string, tier: string) =>
    post<AppResponse>(`/api/apps/${encodeURIComponent(id)}/tier`, { tier })

export type HealthCheck = {
    id: string
    label: string
    ok: boolean
    detail: string
    fix: string | null
}

export async function loadHealth(): Promise<HealthCheck[] | null> {
    const response = await fetch('/api/health')
    if (!response.ok) return null
    const body = (await response.json()) as HealthResponse
    return Array.isArray(body.checks) ? body.checks : null
}
