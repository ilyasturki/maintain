import type { Detector } from '../../core/detector.ts'
import { type Input, finding, isWatched, inputFor, label } from './common.ts'
import { keyOf, snapshotOf } from './snapshot.ts'
import { readState, writeState } from './state.ts'

export const STRIKES = 3

export async function checkDown(
    input: Input,
    strikes: Record<string, { n: number; since: string }> | null,
) {
    const snap = await snapshotOf(input.ctx, input.app, input.config)
    const now = input.ctx.now().toISOString()
    const next: Record<string, { n: number; since: string }> = {}
    const out = []
    for (const page of snap.pages) {
        const failure = page.reply.failure
        if (!failure) continue
        const href = keyOf(page.origin, page.path)
        const before = strikes?.[href]
        const n = strikes ? (before?.n ?? 0) + 1 : STRIKES
        const since = before?.since ?? now
        next[href] = { n, since }
        if (n < STRIKES) continue
        const name = label(page.origin, page.path)
        out.push(
            finding(
                'down',
                href,
                input.tier === 'prod' ? 'critical' : 'high',
                `${name} is down: ${failure.text}`,
                strikes ?
                    `${n} checks in a row failed since ${since}.`
                :   'The check failed just now.',
                {
                    url: href,
                    status: page.reply.status,
                    failure: failure.kind,
                    reason: failure.text,
                    since,
                    probes: n,
                    ms: page.reply.ms,
                },
            ),
        )
    }
    return { findings: out, next }
}

export const down: Detector = {
    id: 'prod/down',
    watcher: 'prod',
    title: 'The site does not answer',
    applies: () => true,
    active: isWatched,
    async run(app, ctx) {
        const input = await inputFor(app, ctx)
        if (!input) return []
        const state = await readState(ctx, app.id)
        const { findings, next } = await checkDown(input, state.fails)
        const fresh = await readState(ctx, app.id)
        fresh.fails = next
        await writeState(ctx, app.id, fresh)
        return findings
    },
}
