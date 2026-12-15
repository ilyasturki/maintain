import type { Detector } from '../../core/detector.ts'
import { type Input, finding, isWatched, inputFor, label } from './common.ts'
import { keyOf, snapshotOf } from './snapshot.ts'
import { type ProdState, readState, writeState } from './state.ts'

export const STRIKES = 3
export const MIN_SPAN_MS = 15 * 60_000
export const SLEEP_GAP_MS = 45 * 60_000

export type Strike = ProdState['fails'][string]
export type Strikes = Record<string, Strike>

export async function networkUp(input: Input): Promise<boolean> {
    try {
        await input.ctx.fetch(input.config.networkProbe, {
            method: 'HEAD',
            signal: AbortSignal.timeout(10_000),
            redirect: 'manual',
        })
        return true
    } catch {
        return false
    }
}

function sinceWords(since: string, nowMs: number): string {
    const ms = Math.max(0, nowMs - Date.parse(since))
    const minutes = Math.max(1, Math.round(ms / 60_000))
    const ago =
        minutes < 90 ? `${minutes} minutes`
        : minutes < 48 * 60 ? `${Math.round(minutes / 60)} hours`
        : `${Math.round(minutes / 1440)} days`
    return `since ${since.slice(11, 16)} UTC on ${since.slice(0, 10)}, ${ago} ago`
}

export type DownMode = 'count' | 'hold'

// 'hold' re-reads the alert from what the daemon already counted and touches nothing.
export async function checkDown(
    input: Input,
    strikes: Strikes | null,
    mode: DownMode = 'count',
) {
    const snap = await snapshotOf(input.ctx, input.app, input.config)
    const nowMs = input.ctx.now().getTime()
    const now = new Date(nowMs).toISOString()
    const failing = snap.pages.filter((page) => page.reply.failure)
    let counting = mode === 'count'
    if (
        counting
        && strikes
        && failing.length > 0
        && !(await networkUp(input))
    ) {
        input.ctx.log('info', `${input.app.id}: no network here, not counting`)
        counting = false
    }
    const next: Strikes = {}
    const out = []
    for (const page of failing) {
        const failure = page.reply.failure
        if (!failure) continue
        const href = keyOf(page.origin, page.path)
        const before = strikes?.[href]
        let current: Strike
        if (!strikes) current = { n: STRIKES, since: now, last: now }
        else if (!counting) {
            if (!before) continue
            current = before
        } else if (
            before
            && nowMs - Date.parse(before.last ?? before.since) <= SLEEP_GAP_MS
        )
            current = { n: before.n + 1, since: before.since, last: now }
        else current = { n: 1, since: now, last: now }
        next[href] = current
        const spanMs = nowMs - Date.parse(current.since)
        if (strikes && (current.n < STRIKES || spanMs < MIN_SPAN_MS)) continue
        const name = label(page.origin, page.path)
        out.push(
            finding(
                'down',
                href,
                input.tier === 'prod' ? 'critical' : 'high',
                `${name} is down: ${failure.text}`,
                strikes ?
                    `${name} has not answered ${sinceWords(current.since, nowMs)} (${current.n} checks in a row).`
                :   'The check failed just now.',
                {
                    url: href,
                    status: page.reply.status,
                    failure: failure.kind,
                    reason: failure.text,
                    since: current.since,
                    probes: current.n,
                    ms: page.reply.ms,
                },
            ),
        )
    }
    return { findings: out, next: counting ? next : (strikes ?? next) }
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
        const { findings, next } = await checkDown(
            input,
            state.fails,
            ctx.scheduled ? 'count' : 'hold',
        )
        if (ctx.scheduled) {
            const fresh = await readState(ctx, app.id)
            fresh.fails = next
            await writeState(ctx, app.id, fresh)
        }
        return findings
    },
}
