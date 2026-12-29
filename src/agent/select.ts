import { loadGlobalSettings } from '../daemon/global.ts'
import { forgetLimit } from '../core/allowance.ts'
import type { Ctx } from '../core/ctx.ts'
import type { Db } from '../core/db.ts'
import { getMeta, setMeta } from '../core/meta.ts'
import { claudeEngine } from './claude.ts'
import { codexEngine } from './codex.ts'
import { claudeSecrets, codexSecrets, ignoredKey } from './credentials.ts'
import {
    ENGINES,
    type Engine,
    type EngineId,
    type EngineStatus,
} from './engine.ts'

export type EngineEnv = {
    db: Db
    ctx: Ctx
    configDir: string
    claudeBin?: string
    engine?: Engine
    // As if no key nor token was given: what its own sign-in says.
    keyless?: boolean
}

const CHOICE = 'ai_engine'
const FIRST = 'ai_engine_first'
const FRESH_MS = 60_000
// Short while something is missing, so that installing or signing in is noticed.
const RECHECK_MS = 3_000

export function chooseEngine(db: Db, id: EngineId): void {
    setMeta(db, CHOICE, id)
    forgetLimit(db)
    askAgain(db, id)
}

export function askAgain(db: Db, id: EngineId): void {
    // A replaced setup token changes nothing `signInOf` sees: picking claude again retries it.
    if (id === 'claude') setMeta(db, DROPPED, '')
    seen.get(db)?.delete(id)
}

const NONE = Promise.resolve({ secrets: {}, problem: null })

export async function engineNamed(
    env: EngineEnv,
    id: EngineId,
): Promise<Engine> {
    if (env.engine?.id === id) return env.engine
    const { ai } = await loadGlobalSettings(env.ctx, env.configDir)
    const made =
        id === 'claude' ?
            await (env.keyless ? NONE : claudeSecrets(ai, env.configDir)).then(
                ({ secrets, problem }) => ({
                    problem,
                    engine: claudeEngine(env.ctx, {
                        ...(env.claudeBin ? { bin: env.claudeBin } : {}),
                        secrets,
                    }),
                }),
            )
        :   await (env.keyless ? NONE : codexSecrets(ai, env.configDir)).then(
                ({ secrets, problem }) => ({
                    problem,
                    engine: codexEngine(env.ctx, {
                        ...(process.env.MAINTAIN_CODEX_BIN ?
                            { bin: process.env.MAINTAIN_CODEX_BIN }
                        :   {}),
                        secrets,
                    }),
                }),
            )
    const { engine, problem } = made
    return {
        ...engine,
        async status() {
            const found = await engine.status()
            const status = id === 'claude' ? withDropped(env.db, found) : found
            if (problem) return { ...status, problem }
            if (id === 'codex' && !status.signedIn && ignoredKey())
                return {
                    ...status,
                    problem: {
                        sentence:
                            'Codex ignores OPENAI_API_KEY. Name the key CODEX_API_KEY.',
                        command: 'codex login',
                    },
                }
            return status
        },
    }
}

type Seen = { at: number; status: Promise<EngineStatus>; last?: EngineStatus }
const seen = new WeakMap<Db, Map<EngineId, Seen>>()

export const connected = (status: EngineStatus): boolean =>
    status.installed && status.signedIn

// A dry run asks no AI anything, so the one in use is taken to be ready.
const notAsked = (engine: EngineId): EngineStatus => ({
    engine,
    installed: true,
    version: null,
    signedIn: true,
    account: null,
    plan: null,
    billing: null,
    models: [],
    expiresAt: null,
    note: 'A dry run does not ask it anything, so this may not be up to date',
    problem: null,
})

export function statusOf(env: EngineEnv, id: EngineId): Promise<EngineStatus> {
    if (env.ctx.dry) return Promise.resolve(notAsked(id))
    const known = seen.get(env.db) ?? new Map<EngineId, Seen>()
    seen.set(env.db, known)
    const now = env.ctx.now().getTime()
    const entry = known.get(id)
    const ready = entry?.last !== undefined && connected(entry.last)
    if (entry && now - entry.at < (ready ? FRESH_MS : RECHECK_MS))
        return ready ?
                Promise.resolve(entry.last as EngineStatus)
            :   entry.status
    const next: Seen = {
        at: now,
        last: entry?.last,
        status: engineNamed(env, id).then((engine) => engine.status()),
    }
    known.set(id, next)
    next.status.then(
        (status) => void (next.last = status),
        (error: unknown) => {
            known.delete(id)
            env.ctx.log('warn', `AI status: ${String(error)}`)
        },
    )
    return ready ? Promise.resolve(entry.last as EngineStatus) : next.status
}

const DROPPED = 'ai_plan_dropped'
const signInOf = (status: EngineStatus): string =>
    `${status.version} ${status.expiresAt}`

// A claude that says it is signed in by plan and then refuses to work on it: `-p` no longer takes the sign-in.
export async function noteOutcome(
    db: Db,
    engine: Engine,
    outcome: { ok: boolean; failure?: string },
): Promise<void> {
    if (engine.id !== 'claude') return
    if (outcome.ok) return void setMeta(db, DROPPED, '')
    if (outcome.failure !== 'signed-out') return
    const status = await engine.status()
    if (status.billing === 'plan' && status.signedIn)
        setMeta(db, DROPPED, signInOf(status))
    seen.get(db)?.delete('claude')
}

function withDropped(db: Db, status: EngineStatus): EngineStatus {
    if (getMeta(db, DROPPED) !== signInOf(status) || status.billing !== 'plan')
        return status
    return {
        ...status,
        signedIn: false,
        problem: {
            sentence:
                'This version of Claude no longer works on your plan here. Sign in again, or use an API key.',
            command: 'claude auth login',
        },
    }
}

export async function chosenId(env: EngineEnv): Promise<EngineId> {
    if (env.engine) return env.engine.id
    const { ai } = await loadGlobalSettings(env.ctx, env.configDir)
    const picked = (getMeta(env.db, CHOICE)
        ?? ai.engine
        ?? getMeta(env.db, FIRST)) as EngineId | null
    if (picked) return picked
    for (const id of ENGINES)
        if (connected(await statusOf(env, id))) {
            // Each AI is a paid account: after the first one used, only the user switches.
            setMeta(env.db, FIRST, id)
            return id
        }
    return 'claude'
}

export const usedBefore = (db: Db): boolean =>
    Boolean(getMeta(db, CHOICE) || getMeta(db, FIRST))

export const chosenEngine = async (env: EngineEnv): Promise<Engine> =>
    env.engine ?? engineNamed(env, await chosenId(env))

// `fresh` asks again, for after a run that may have failed because the sign-in is gone.
export async function engineReady(
    env: EngineEnv,
    fresh = false,
): Promise<boolean> {
    const id = await chosenId(env)
    if (fresh) seen.get(env.db)?.delete(id)
    return connected(await statusOf(env, id))
}
