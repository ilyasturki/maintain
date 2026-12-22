import { type RunEvent, lastRunEventId, runEventsAfter } from '../core/live.ts'
import type { ChangeState } from '../core/changes.ts'
import type { LiveEvent } from './product.ts'
import type { QueryEnv } from './queries.ts'

const POLL_MS = 400
const KEEPALIVE_MS = 15_000
const PAGE = 200

const toLive = (event: RunEvent): LiveEvent => ({
    id: event.id,
    at: event.ts,
    projectId: event.appId,
    changeId: event.changeId,
    kind: event.kind,
    sentence: event.sentence,
    step: event.step,
    state: event.state as ChangeState | null,
})

function startAfter(env: QueryEnv, request: Request, url: URL): number {
    const given =
        request.headers.get('last-event-id') ?? url.searchParams.get('after')
    const number = given ? Number(given) : Number.NaN
    return Number.isSafeInteger(number) && number >= 0 ?
            number
        :   lastRunEventId(env.db)
}

export function liveResponse(
    env: QueryEnv,
    request: Request,
    url: URL,
    changeId: string | null = null,
): Response {
    const encoder = new TextEncoder()
    let after = startAfter(env, request, url)
    let timer: ReturnType<typeof setInterval> | undefined
    let quietSince = Date.now()
    const stop = (): void => clearInterval(timer)
    const body = new ReadableStream<Uint8Array>({
        start(controller) {
            const send = (text: string): void => {
                controller.enqueue(encoder.encode(text))
                quietSince = Date.now()
            }
            const pump = (): void => {
                try {
                    for (;;) {
                        const events = runEventsAfter(
                            env.db,
                            after,
                            changeId,
                            PAGE,
                        )
                        for (const event of events) {
                            after = event.id
                            send(
                                `id: ${event.id}\ndata: ${JSON.stringify(toLive(event))}\n\n`,
                            )
                        }
                        if (events.length < PAGE) break
                    }
                    if (Date.now() - quietSince > KEEPALIVE_MS) send(': \n\n')
                } catch {
                    stop()
                    try {
                        controller.close()
                    } catch {}
                }
            }
            send(`: \n\n`)
            pump()
            timer = setInterval(pump, POLL_MS)
            request.signal.addEventListener('abort', stop)
        },
        cancel: stop,
    })
    return new Response(body, {
        headers: {
            'content-type': 'text/event-stream',
            'cache-control': 'no-store',
            'x-accel-buffering': 'no',
        },
    })
}
