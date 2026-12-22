import { loadGlobalSettings } from '../daemon/global.ts'
import {
    noteActive,
    readAllowance,
    recordAllowance,
} from '../core/allowance.ts'
import { getMeta, setMeta } from '../core/meta.ts'
import {
    type EngineEnv,
    chosenId,
    connected,
    engineNamed,
    statusOf,
} from './select.ts'

export const IDLE_REFRESH_MS = 10 * 60_000

// Returns the share of the week used up, when the AI runs on a plan and says it.
export async function refreshAllowance(
    env: EngineEnv,
    maxAgeMs: number,
): Promise<number | null> {
    const { db, ctx } = env
    const id = await chosenId(env)
    const status = await statusOf(env, id)
    const { ai } = await loadGlobalSettings(ctx, env.configDir)
    noteActive(db, {
        engine: id,
        billing: status.billing,
        dailyUsd: ai.dailyUsd,
    })
    if (!connected(status) || status.billing !== 'plan') return null
    const now = ctx.now()
    const key = `ai_read_at_${id}`
    if (now.getTime() - Number(getMeta(db, key) ?? 0) >= maxAgeMs) {
        setMeta(db, key, String(now.getTime()))
        const engine = await engineNamed(env, id)
        for (const reading of (await engine.allowance?.()) ?? [])
            recordAllowance(db, {
                engine: id,
                span: reading.window,
                usedPercent: reading.usedPercent,
                spentUsd: null,
                resetsAt: reading.resetsAt,
                readAt: ctx.now().toISOString(),
            })
    }
    return readAllowance(db, 'week', ctx.now(), id)?.usedPercent ?? null
}

export const tryRefresh = (
    env: EngineEnv,
    maxAgeMs: number,
): Promise<number | null> =>
    refreshAllowance(env, maxAgeMs).catch((error: unknown) => {
        env.ctx.log('warn', `AI allowance: ${String(error)}`)
        return null
    })

const pending = new Set<Promise<unknown>>()

// A reading takes seconds, so no run waits for one.
export function readSoon(env: EngineEnv, maxAgeMs: number): void {
    const reading: Promise<unknown> = tryRefresh(env, maxAgeMs).finally(() =>
        pending.delete(reading),
    )
    pending.add(reading)
}

export const readingsDone = (): Promise<unknown> => Promise.all(pending)
