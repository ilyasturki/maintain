import type { EngineId, EngineStatus } from '../agent/engine.ts'
import { claudeEngine } from '../agent/claude.ts'
import { aiStop, readAllowance, stopPercent } from '../core/allowance.ts'
import type { Db } from '../core/db.ts'
import { AGENT_MODEL } from '../fix/attempt.ts'
import { sandboxRefusal } from '../fix/sandbox.ts'
import { fixEnv } from './now.ts'
import type { Ai } from './product.ts'
import type { QueryEnv } from './queries.ts'

const FRESH_MS = 60_000

type Probe = { status: EngineStatus; sandboxed: boolean }
type Cached = {
    at: number
    value: Probe | null
    pending: Promise<Probe> | null
}

const cache = new WeakMap<Db, Cached>()

async function probe(env: QueryEnv): Promise<Probe> {
    const engine =
        env.engine
        ?? claudeEngine(env.ctx, { bin: process.env.MAINTAIN_CLAUDE_BIN })
    const [status, refusal] = await Promise.all([
        engine.status(),
        sandboxRefusal(fixEnv(env)),
    ])
    return { status, sandboxed: refusal === null }
}

async function probed(env: QueryEnv): Promise<Probe> {
    const now = env.ctx.now().getTime()
    const entry = cache.get(env.db) ?? { at: 0, value: null, pending: null }
    cache.set(env.db, entry)
    if (!entry.pending && (!entry.value || now - entry.at > FRESH_MS)) {
        entry.pending = probe(env)
            .then((value) => {
                entry.value = value
                entry.at = now
                return value
            })
            .finally(() => {
                entry.pending = null
            })
        entry.pending.catch((error: unknown) =>
            env.ctx.log('warn', `AI status: ${String(error)}`),
        )
    }
    return entry.value ?? (entry.pending as Promise<Probe>)
}

const NAMES: Record<EngineId, string> = { claude: 'Claude', codex: 'Codex' }
export const engineName = (id: EngineId): string => NAMES[id]

export async function aiOf(
    env: QueryEnv,
): Promise<{ ai: Ai; sandboxed: boolean }> {
    const { status, sandboxed } = await probed(env)
    const now = env.ctx.now()
    const week = readAllowance(env.db, 'week', now)
    const stop = aiStop(env.db, now)
    return {
        sandboxed,
        ai: {
            engine: status.engine,
            connected: status.installed && status.signedIn,
            account: status.account,
            plan: status.plan,
            billing: status.billing,
            model: AGENT_MODEL,
            usedPercent: week?.usedPercent ?? null,
            stopAtPercent: stopPercent(env.db),
            resetsAt: week?.resetsAt ?? stop?.until ?? null,
            problem: status.problem,
        },
    }
}
