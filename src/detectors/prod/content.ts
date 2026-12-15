import { type Input, finding, label, prodDetector } from './common.ts'
import { text } from './net.ts'
import { keyOf, snapshotOf } from './snapshot.ts'

const MARKER =
    /internal server error|application error|unhandled runtime error|bad gateway|service unavailable|gateway time-?out|server error \(500\)/i
const TITLE = /<title[^>]*>([^<]*)<\/title>/i
const HEADING = /<h1[^>]*>([\s\S]*?)<\/h1>/i
const SMALL_PAGE = 5_000

export function errorPageMarker(body: string): string | null {
    const title = TITLE.exec(body)?.[1] ?? ''
    const heading = HEADING.exec(body)?.[1]?.replace(/<[^>]+>/g, '') ?? ''
    const found =
        MARKER.exec(title)?.[0]
        ?? MARKER.exec(heading)?.[0]
        ?? (body.length < SMALL_PAGE ? MARKER.exec(body)?.[0] : undefined)
    return found ?? null
}

export async function checkContent(input: Input) {
    const snap = await snapshotOf(input.ctx, input.app, input.config)
    const out = []
    const homes = new Set(
        input.config.urls.map((origin) =>
            keyOf(origin, input.config.paths[0] as string),
        ),
    )
    for (const page of snap.pages) {
        const reply = page.reply
        if (reply.failure || reply.status === null || reply.status >= 300)
            continue
        const body = text(reply)
        const href = keyOf(page.origin, page.path)
        const name = label(page.origin, page.path)
        const marker = errorPageMarker(body)
        if (marker)
            out.push(
                finding(
                    'error-page',
                    href,
                    'high',
                    `${name} serves an error page as if it worked`,
                    `The page says "${marker}" but answers ${reply.status}.`,
                    { url: href, status: reply.status, marker },
                ),
            )
        const { expect } = input.config
        if (expect && homes.has(href) && !body.includes(expect))
            out.push(
                finding(
                    'text-missing',
                    href,
                    'high',
                    `${name} no longer shows "${expect}"`,
                    `The page answers ${reply.status} but the expected text is not in it.`,
                    { url: href, status: reply.status, expect },
                ),
            )
    }
    return out
}

export const content = prodDetector(
    'prod/content',
    'The page shows the expected text and no error page',
    checkContent,
)
