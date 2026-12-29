import type { PostRoutes, ProductError } from '../../../src/api/product.ts'
import { CLOCK_HEADER, clockHeader } from '../../../src/api/when.ts'
import { CLOCK } from './words.ts'

export class Refused extends Error {
    status: number
    constructor(message: string, status: number) {
        super(message)
        this.status = status
    }
}

export class Unreachable extends Error {}

async function send<T>(
    path: string,
    init?: RequestInit,
    seconds = 20,
): Promise<T> {
    let response: Response
    try {
        response = await fetch(path, {
            ...init,
            headers: { ...init?.headers, [CLOCK_HEADER]: clockHeader(CLOCK) },
            signal: AbortSignal.timeout(seconds * 1000),
        })
    } catch {
        throw new Unreachable('No answer. Nothing was changed')
    }
    if (response.status === 401) location.reload()
    const body = (await response.json().catch(() => null)) as T | null
    if (body === null) throw new Unreachable('No answer. Try again')
    if (!response.ok)
        throw new Refused((body as ProductError).error, response.status)
    return body
}

export const get = <T>(path: string, seconds?: number): Promise<T> =>
    send<T>(path, undefined, seconds)

type Fill<P extends string> =
    P extends `${infer A}:id${infer B}` ? `${A}${string}${B}` : P

export const post = <P extends keyof PostRoutes>(
    path: Fill<P>,
    body: PostRoutes[P]['body'],
    seconds?: number,
): Promise<PostRoutes[P]['answer']> =>
    send(
        path,
        {
            method: 'POST',
            headers: { 'x-maintain': '1', 'content-type': 'application/json' },
            ...(body === null ? {} : { body: JSON.stringify(body) }),
        },
        seconds,
    )

// Leaves with the page: nothing waits for its answer.
export const farewell = (path: string): void =>
    void fetch(path, {
        method: 'POST',
        headers: { 'x-maintain': '1' },
        keepalive: true,
    }).catch(() => {})

export const on = (id: string): string => encodeURIComponent(id)
