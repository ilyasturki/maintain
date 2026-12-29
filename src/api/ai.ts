import { ENGINES, type EngineId, type EngineStatus } from '../agent/engine.ts'
import { keyGivenOnPage } from '../agent/credentials.ts'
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
import { writeConfigKeys } from '../core/config-write.ts'
import type { Db } from '../core/db.ts'
import { UsageError } from '../core/errors.ts'
import { AGENT_MODEL } from '../fix/attempt.ts'
import { loadGlobalSettings } from '../daemon/global.ts'
import { sandboxRefusal } from '../fix/sandbox.ts'
import { type Separation, separationTrouble } from '../fix/separation.ts'
import { fixEnv } from './now.ts'
import type { Body } from './actions.ts'
import type { Ai, EngineChoice } from './product.ts'
import type { QueryEnv } from './queries.ts'

const FRESH_MS = 60_000
const SIGN_IN = /^(claude auth|codex) login$/

const separations = new WeakMap<
    Db,
    { at: number; found: Promise<Separation | null> }
>()

const HOSTED: Separation = {
    now: 'the person who hosts it has to let it keep the work away from your files',
    waits: 'the person who hosts it lets it keep the work away from your files',
}

function separation(env: QueryEnv): Promise<Separation | null> {
    const now = env.ctx.now().getTime()
    const known = separations.get(env.db)
    if (known && now - known.at < FRESH_MS) return known.found
    const found = sandboxRefusal(fixEnv(env)).then((why) =>
        why === null ? null
        : env.hosted ? HOSTED
        : separationTrouble(env.ctx),
    )
    separations.set(env.db, { at: now, found })
    found.catch(() => separations.delete(env.db))
    return found
}

export const engineEnv = (env: QueryEnv): EngineEnv => ({
    db: env.db,
    ctx: env.ctx,
    configDir: env.configDir,
    claudeBin: process.env.MAINTAIN_CLAUDE_BIN,
    ...(env.engine ? { engine: env.engine } : {}),
})

const NAMES: Record<EngineId, string> = { claude: 'Claude', codex: 'ChatGPT' }
export const engineName = (id: EngineId): string => NAMES[id]

// The page signs in by itself, and hosted, nobody reading it has the terminal.
const byHand = (
    { hosted }: QueryEnv,
    { problem }: EngineStatus,
): EngineStatus['problem'] =>
    problem?.command && (hosted || SIGN_IN.test(problem.command)) ?
        {
            sentence:
                hosted ?
                    problem.sentence.replace(
                        'Sign in again, or use a key',
                        'Use a key',
                    )
                :   problem.sentence,
            command: null,
        }
    :   problem

const describe = (env: QueryEnv, status: EngineStatus) => ({
    engine: status.engine,
    installed: status.installed,
    connected: connected(status),
    account: status.account,
    plan: status.plan,
    billing: status.billing,
    note: status.note ?? null,
    problem: byHand(env, status),
})

export async function enginesOf(env: QueryEnv): Promise<EngineChoice[]> {
    const asked = engineEnv(env)
    const chosen = await chosenId(asked)
    const other = {
        connected: false,
        note: null,
        problem: {
            sentence: 'A dry run does not ask it anything',
            command: null,
        },
    }
    return Promise.all(
        ENGINES.map(async (id) => ({
            ...describe(env, await statusOf(asked, id)),
            ...(env.ctx.dry && id !== chosen ? other : {}),
            engine: id,
            chosen: id === chosen,
        })),
    )
}

// Another connected AI, which only the user may switch to.
export async function spareEngine(env: QueryEnv): Promise<EngineId | null> {
    const others = await enginesOf(env)
    return others.find((e) => e.connected && !e.chosen)?.engine ?? null
}

export async function aiOf(
    env: QueryEnv,
): Promise<{ ai: Ai; separation: Separation | null }> {
    const asked = engineEnv(env)
    const id = await chosenId(asked)
    const [status, engine, apart] = await Promise.all([
        statusOf(asked, id),
        engineNamed(asked, id),
        env.ctx.dry ? null : separation(env),
    ])
    const now = env.ctx.now()
    const week = readAllowance(env.db, 'week', now, id)
    const stop = aiStop(env.db, now)
    const keyed = status.billing === 'key'
    const { ai } = await loadGlobalSettings(env.ctx, env.configDir)
    return {
        separation: apart,
        ai: {
            ...describe(env, status),
            keyGiven: keyGivenOnPage(env.configDir, id),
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

export async function setDailyUsd(env: QueryEnv, usd: unknown): Promise<void> {
    if (typeof usd !== 'number' || !(usd >= 0 && usd <= 10_000))
        throw new UsageError('Write an amount in dollars, from 0 to 10000')
    writeConfigKeys(env.configDir, ['ai'], {
        dailyUsd: Math.round(usd * 100) / 100,
    })
    await tryRefresh(engineEnv(env), IDLE_REFRESH_MS)
}

export async function pickEngine(env: QueryEnv, body: Body): Promise<Ai> {
    const id = ENGINES.find((known) => known === body.engine)
    if (!id) throw new UsageError('Choose Claude or ChatGPT')
    chooseEngine(env.db, id)
    await tryRefresh(engineEnv(env), IDLE_REFRESH_MS)
    return (await aiOf(env)).ai
}
