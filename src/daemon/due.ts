import { DAY_MS, type Effective } from '../core/settings.ts'
import type { Tier, Watcher } from '../core/types.ts'

export type RunRow = {
    id: number
    appId: string
    watcher: Watcher
    detector: string
    startedAt: string
    ok: boolean
}

export type DueApp = {
    id: string
    tier: Tier
    paused: boolean
    configError: string | null
    settings: Effective | null
    watchers: Watcher[]
    // When GitHub last said that something moved.
    askedAt?: string | null
    // How soon a failed look at GitHub is tried again, when it is looked at less often.
    retryMs?: number
}

export type DueReason =
    | 'never run'
    | 'due'
    | 'asked'
    | 'scheduled'
    | 'backing off'
    | 'app paused'
    | 'watcher off'
    | 'archived'
    | 'config invalid'

export type DueRow = {
    appId: string
    watcher: Watcher
    lastRun: string | null
    nextRun: string | null
    due: boolean
    reason: DueReason
    failures: number
    detail: string
}

type Round = { startedAt: number; ok: boolean }

// A round is one pass of a watcher over an app: it ends where a detector would repeat.
export function rounds(runs: RunRow[]): Round[] {
    const out: Round[] = []
    let seen = new Set<string>()
    let current: Round | null = null
    for (const run of runs.toSorted((a, b) => a.id - b.id)) {
        if (!current || seen.has(run.detector)) {
            current = { startedAt: Date.parse(run.startedAt), ok: true }
            out.push(current)
            seen = new Set()
        }
        seen.add(run.detector)
        if (!run.ok) current.ok = false
    }
    return out
}

export function backoffMs(baseMs: number, failures: number): number {
    const cap = Math.max(baseMs, DAY_MS)
    return Math.min(baseMs * 2 ** Math.min(failures, 30), cap)
}

export function computeDue(input: {
    apps: DueApp[]
    runs: RunRow[]
    now: Date
}): DueRow[] {
    const now = input.now.getTime()
    const rows: DueRow[] = []
    for (const app of input.apps) {
        for (const watcher of app.watchers) {
            const mine = input.runs.filter(
                (r) => r.appId === app.id && r.watcher === watcher,
            )
            const history = rounds(mine)
            const last = history.at(-1)
            let failures = 0
            for (const round of history.toReversed()) {
                if (round.ok) break
                failures++
            }
            const base: Omit<DueRow, 'due' | 'reason' | 'detail' | 'nextRun'> =
                {
                    appId: app.id,
                    watcher,
                    lastRun:
                        last ? new Date(last.startedAt).toISOString() : null,
                    failures,
                }
            const blocked = (reason: DueReason, detail: string): DueRow => ({
                ...base,
                nextRun: null,
                due: false,
                reason,
                detail,
            })
            if (app.configError)
                rows.push(blocked('config invalid', app.configError))
            else if (app.paused) rows.push(blocked('app paused', 'paused'))
            else if (app.tier === 'archived' && watcher !== 'security')
                rows.push(
                    blocked('archived', 'archived apps run only security'),
                )
            else if (!app.settings?.watcherOn[watcher])
                rows.push(blocked('watcher off', `${watcher} is switched off`))
            else {
                const every = app.settings.intervalMs[watcher]
                const interval = backoffMs(
                    failures > 0 && watcher === 'ci' ?
                        (app.retryMs ?? every)
                    :   every,
                    failures,
                )
                if (!last) {
                    rows.push({
                        ...base,
                        nextRun: new Date(now).toISOString(),
                        due: true,
                        reason: 'never run',
                        detail: 'has not run yet',
                    })
                    continue
                }
                if (
                    watcher === 'ci'
                    && app.askedAt
                    && Date.parse(app.askedAt) > last.startedAt
                ) {
                    rows.push({
                        ...base,
                        nextRun: app.askedAt,
                        due: true,
                        reason: 'asked',
                        detail: 'GitHub said that something changed',
                    })
                    continue
                }
                const next = last.startedAt + interval
                const isDue = next <= now
                const backing = failures > 0
                rows.push({
                    ...base,
                    nextRun: new Date(next).toISOString(),
                    due: isDue,
                    reason:
                        isDue ?
                            backing ? 'backing off'
                            :   'due'
                        : backing ? 'backing off'
                        : 'scheduled',
                    detail:
                        backing ?
                            `${failures} failed run${failures === 1 ? '' : 's'} in a row, retry every ${Math.round(interval / 60_000)} min`
                        :   `every ${Math.round(every / 60_000)} min`,
                })
            }
        }
    }
    return rows
}
