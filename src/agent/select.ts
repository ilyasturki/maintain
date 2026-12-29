import { createHash, randomUUID } from 'node:crypto'
import { stat } from 'node:fs/promises'
import { join } from 'node:path'
import { loadGlobalSettings } from '../daemon/global.ts'
import { forgetLimit } from '../core/allowance.ts'
import type { Ctx } from '../core/ctx.ts'
import type { Db } from '../core/db.ts'
import { getMeta, setMeta } from '../core/meta.ts'
import { claudeEngine } from './claude.ts'
import { codexEngine } from './codex.ts'
import {
    claudeSecrets,
    codexHome,
    codexSecrets,
    keyGivenOnPage,
    ignoredKey,
} from './credentials.ts'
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
    setMeta(db, REFUSED(id), null)
    setMeta(db, ASKED(id), randomUUID())
    seen.get(db)?.delete(id)
}

// Tells one key or sign-in from the next, which the program itself does not.
async function markOf(
    env: EngineEnv,
    id: EngineId,
    secrets: object,
    status: EngineStatus,
): Promise<string> {
    const [held, kept] = await Promise.all([
        JSON.stringify(secrets),
        id === 'codex' ?
            stat(join(codexHome(), 'auth.json')).catch(() => null)
        :   null,
    ])
    const own =
        held === '{}' ?
            String(kept?.mtimeMs ?? '')
        :   createHash('sha256').update(held).digest('hex').slice(0, 16)
    if (status.billing !== 'key')
        return `plan ${own} ${status.account} ${status.version} ${status.expiresAt}`
    // Whoever reads the page cannot give again a key that came another way: it is tried again the next day.
    return keyGivenOnPage(env.configDir, id) ?
            `key ${own}`
        :   `key ${own} ${env.ctx.now().toISOString().slice(0, 10)}`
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
                    secrets,
                    engine: claudeEngine(env.ctx, {
                        ...(env.claudeBin ? { bin: env.claudeBin } : {}),
                        secrets,
                    }),
                }),
            )
        :   await (env.keyless ? NONE : codexSecrets(ai, env.configDir)).then(
                ({ secrets, problem }) => ({
                    problem,
                    secrets,
                    engine: codexEngine(env.ctx, {
                        ...(process.env.MAINTAIN_CODEX_BIN ?
                            { bin: process.env.MAINTAIN_CODEX_BIN }
                        :   {}),
                        secrets,
                    }),
                }),
            )
    const { engine, problem, secrets } = made
    const asked = getMeta(env.db, ASKED(id))
    return {
        ...engine,
        givenKey: 'apiKey' in secrets,
        async refused() {
            const status = await engine.status()
            const mark = await markOf(env, id, secrets, status)
            // Another key or sign-in may have come while this one was running.
            if (status.signedIn && getMeta(env.db, ASKED(id)) === asked)
                setMeta(env.db, REFUSED(id), mark)
        },
        async status() {
            const said = await engine.status()
            const status =
                (
                    said.signedIn
                    && getMeta(env.db, REFUSED(id))
                        === (await markOf(env, id, secrets, said))
                ) ?
                    refusedStatus(said)
                :   said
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

const REFUSED = (id: EngineId): string => `ai_refused:${id}`
const ASKED = (id: EngineId): string => `ai_asked:${id}`

// A program goes on saying it is signed in with what its maker no longer takes: only a run tells.
export async function noteOutcome(
    db: Db,
    engine: Engine,
    outcome: { ok: boolean; failure?: string },
): Promise<void> {
    if (outcome.ok) return setMeta(db, REFUSED(engine.id), null)
    if (outcome.failure !== 'signed-out') return
    await engine.refused?.()
    seen.get(db)?.delete(engine.id)
}

export const MAKERS: Record<EngineId, string> = {
    claude: 'Anthropic',
    codex: 'OpenAI',
}

function refusedStatus(status: EngineStatus): EngineStatus {
    return {
        ...status,
        signedIn: false,
        problem:
            status.billing === 'key' ?
                {
                    sentence: `${MAKERS[status.engine]} no longer takes this key, or it has no credit left. Give another one, or add credit there and give this one again.`,
                    command: null,
                }
            :   {
                    sentence:
                        'This sign-in no longer works on your plan. Sign in again, or use a key.',
                    command:
                        status.engine === 'claude' ?
                            'claude auth login'
                        :   'codex login',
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
