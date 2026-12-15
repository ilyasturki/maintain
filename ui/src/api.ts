import type {
    AppsResponse,
    ErrorResponse,
    FindingsResponse,
    StatusResponse,
} from '../../src/api/types.ts'

async function get<T>(path: string): Promise<T> {
    const response = await fetch(path)
    if (!response.ok) {
        const body = (await response
            .json()
            .catch(() => null)) as ErrorResponse | null
        throw new Error(body?.error ?? `${path}: ${response.status}`)
    }
    return (await response.json()) as T
}

export const loadStatus = () => get<StatusResponse>('/api/status')
export const loadApps = () => get<AppsResponse>('/api/apps')
export const loadFindings = () =>
    get<FindingsResponse>('/api/findings?state=active')
