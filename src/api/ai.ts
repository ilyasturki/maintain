import { ENGINES, type EngineId, type EngineStatus } from '../agent/engine.ts'
import { IDLE_REFRESH_MS, tryRefresh } from '../agent/allowance.ts'
import {
    type EngineEnv,
    chooseEngine,
    chosenId,
    connected,
    engineNamed,
    statusOf,
} from '../agent/select.ts'
import {
    aiStop,
    readAllowance,
    spentToday,
    stopPercent,
} from '../core/allowance.ts'
import type { Db } from '../core/db.ts'
import { UsageError } from '../core/errors.ts'
import { AGENT_MODEL } from '../fix/attempt.ts'
import { loadGlobalSettings } from '../daemon/global.ts'
import { sandboxRefusal } from '../fix/sandbox.ts'
import { fixEnv } from './now.ts'
import type { Body } from './actions.ts'
import type { Ai, EngineChoice } from './product.ts'
import type { QueryEnv } from './queries.ts'

const FRESH_MS = 60_000

const sandboxes = new WeakMap<Db, { at: number; refused: Promise<boolean> }>()

function sandboxed(env: QueryEnv): Promise<boolean> {
    const now = env.ctx.now().getTime()
    const known = sandboxes.get(env.db)
    if (known && now - known.at < FRESH_MS) return known.refused
    const refused = sandboxRefusal(fixEnv(env)).then((why) => why === null)
    sandboxes.set(env.db, { at: now, refused })
    refused.catch(() => sandboxes.delete(env.db))
    return refused
}

const engineEnv = (env: QueryEnv): EngineEnv => ({
    db: env.db,
    ctx: env.ctx,
    configDir: env.configDir,
    claudeBin: process.env.MAINTAIN_CLAUDE_BIN,
    ...(env.engine ? { engine: env.engine } : {}),
})

const NAMES: Record<EngineId, string> = { claude: 'Claude', codex: 'Codex' }
export const engineName = (id: EngineId): string => NAMES[id]

const describe = (status: EngineStatus) => ({
    engine: status.engine,
    connected: connected(status),
    account: status.account,
    plan: status.plan,
    billing: status.billing,
    note: status.note ?? null,
    problem: status.problem,
})

export async function enginesOf(env: QueryEnv): Promise<EngineChoice[]> {
    const asked = engineEnv(env)
    const chosen = await chosenId(asked)
    return Promise.all(
        ENGINES.map(async (id) => ({
            ...describe(await statusOf(asked, id)),
            engine: id,
            chosen: id === chosen,
        })),
    )
}

export async function aiOf(
    env: QueryEnv,
): Promise<{ ai: Ai; sandboxed: boolean }> {
    const asked = engineEnv(env)
    const id = await chosenId(asked)
    const [status, engine, safe] = await Promise.all([
        statusOf(asked, id),
        engineNamed(asked, id),
        sandboxed(env),
    ])
    const now = env.ctx.now()
    const week = readAllowance(env.db, 'week', now, id)
    const stop = aiStop(env.db, now)
    const keyed = status.billing === 'key'
    const { ai } = await loadGlobalSettings(env.ctx, env.configDir)
    return {
        sandboxed: safe,
        ai: {
            ...describe(status),
            model: engine.model?.(AGENT_MODEL) ?? AGENT_MODEL,
            usedPercent: week?.usedPercent ?? null,
            stopAtPercent: stopPercent(env.db),
            resetsAt:
                week?.resetsAt ?? (stop && !stop.guessed ? stop.until : null),
            dailyUsd: keyed ? ai.dailyUsd : null,
            spentTodayUsd: keyed ? spentToday(env.db, id, now) : null,
        },
    }
}

export async function pickEngine(env: QueryEnv, body: Body): Promise<Ai> {
    const id = ENGINES.find((known) => known === body.engine)
    if (!id) throw new UsageError('Choose Claude or Codex')
    chooseEngine(env.db, id)
    await tryRefresh(engineEnv(env), IDLE_REFRESH_MS)
    return (await aiOf(env)).ai
}
