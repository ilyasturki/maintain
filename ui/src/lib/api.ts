import type {
    ActionBody,
    AppResponse,
    AppsResponse,
    ErrorResponse,
    EventsResponse,
    FindingResponse,
    FindingsResponse,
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

export const act = (id: string, action: FindingAction, reason?: string) =>
    post<FindingResponse>(
        `/api/findings/${id}/${action}`,
        reason ? { reason } : undefined,
    )
export const setGlobalPause = (paused: boolean) =>
    post<{ paused: boolean }>(paused ? '/api/pause' : '/api/resume')
export const setAppPause = (id: string, paused: boolean) =>
    post<AppResponse>(
        `/api/apps/${encodeURIComponent(id)}/${paused ? 'pause' : 'resume'}`,
    )

export type HealthCheck = {
    name: string
    ok: boolean
    detail: string
    fix: string | null
}

export async function loadHealth(): Promise<HealthCheck[] | null> {
    const response = await fetch('/api/health')
    if (response.status === 404) return null
    if (!response.ok) return null
    const body = (await response.json()) as unknown
    const list =
        Array.isArray(body) ? body : (body as { checks?: unknown }).checks
    if (!Array.isArray(list)) return null
    return list.map((raw) => {
        const row = raw as Record<string, unknown>
        return {
            name: String(row.name ?? row.id ?? 'check'),
            ok: row.ok === true,
            detail: String(row.detail ?? ''),
            fix: (row.fix ?? row.howToFix ?? null) as string | null,
        }
    })
}
