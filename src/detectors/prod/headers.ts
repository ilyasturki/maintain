import { type Input, finding, label, prodDetector } from './common.ts'
import { snapshotOf } from './snapshot.ts'

const VERSIONED = /[A-Za-z][\w.-]*\/\d/

export async function checkHeaders(input: Input) {
    const snap = await snapshotOf(input.ctx, input.app, input.config)
    const out = []
    const seen = new Set<string>()
    for (const page of snap.pages) {
        const { reply } = page
        // A 3xx without failure is a redirect left unfollowed: not the app's page.
        if (reply.failure || reply.status! >= 300 || seen.has(page.origin))
            continue
        seen.add(page.origin)
        const name = label(page.origin)
        if (
            page.origin.startsWith('https:')
            && !reply.headers['strict-transport-security']
        )
            out.push(
                finding(
                    'no-hsts',
                    page.host,
                    'low',
                    `${name} does not ask browsers to stay on https`,
                    'The Strict-Transport-Security header is missing.',
                    { host: page.host },
                ),
            )
        const server = reply.headers.server
        const powered = reply.headers['x-powered-by']
        const leaked = [server, powered].find((v) => v && VERSIONED.test(v))
        if (leaked)
            out.push(
                finding(
                    'server-version',
                    page.host,
                    'low',
                    `${name} tells visitors which server version it runs`,
                    `A header says "${leaked}".`,
                    { host: page.host, header: leaked },
                ),
            )
    }
    return out
}

export const headers = prodDetector(
    'prod/headers',
    'Basic security headers are present',
    checkHeaders,
    { slow: true },
)
