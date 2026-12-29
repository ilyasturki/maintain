import { IDLE_REFRESH_MS, tryRefresh } from '../agent/allowance.ts'
import { dropKey, keepKey } from '../agent/credentials.ts'
import type { EngineId } from '../agent/engine.ts'
import {
    type SignIn,
    giveCode,
    lookAtSignIn,
    startSignIn,
    stopSignIn,
} from '../agent/sign-in.ts'
import { chooseEngine, connected, statusOf } from '../agent/select.ts'
import { UsageError } from '../core/errors.ts'
import { TransitionError } from '../core/finding.ts'
import { rememberSecret } from '../core/scrub.ts'
import { WAYS_IN, type WayIn } from '../core/settings.ts'
import { loadGlobalSettings } from '../daemon/global.ts'
import type { Body } from './actions.ts'
import { aiOf, engineEnv, engineName } from './ai.ts'
import type { Ai, WaysIn } from './product.ts'
import type { QueryEnv } from './queries.ts'

const ENGINE = { claude: 'claude', chatgpt: 'codex' } as const

const SEVERAL = 'This is not a way to sign in'

async function offeredBy(env: QueryEnv): Promise<readonly WayIn[]> {
    const { ai } = await loadGlobalSettings(env.ctx, env.configDir)
    return ai.waysIn ?? (env.hosted ? ['key'] : WAYS_IN)
}

async function mustOffer(env: QueryEnv, way: WayIn): Promise<void> {
    if (!(await offeredBy(env)).includes(way))
        throw new TransitionError(
            'This way to sign in is not offered here. The person who runs this can allow it',
        )
}

export async function waysIn(env: QueryEnv): Promise<WaysIn> {
    const { ai } = await loadGlobalSettings(env.ctx, env.configDir)
    const [offered, claude, codex] = await Promise.all([
        offeredBy(env),
        statusOf(engineEnv(env), 'claude'),
        statusOf(engineEnv(env), 'codex'),
    ])
    const both = [claude, codex]
    const ready = (way: WayIn): boolean =>
        way === 'key' ?
            both.some((one) => connected(one) && one.billing === 'key')
        :   both.some(
                (one) =>
                    one.engine === ENGINE[way]
                    && connected(one)
                    && one.billing !== 'key',
            )
    return {
        ways: offered.map((way) => ({
            way,
            connected: ready(way),
            installed:
                way === 'key' ?
                    both.some((one) => one.installed)
                :   both.some(
                        (one) => one.engine === ENGINE[way] && one.installed,
                    ),
        })),
        dailyUsd: ai.dailyUsd,
        hosted: env.hosted === true,
    }
}

async function use(env: QueryEnv, id: EngineId): Promise<void> {
    chooseEngine(env.db, id)
    await tryRefresh(engineEnv(env), IDLE_REFRESH_MS)
}

export async function startWay(env: QueryEnv, body: Body): Promise<SignIn> {
    const { way } = body
    if (way !== 'claude' && way !== 'chatgpt') throw new UsageError(SEVERAL)
    await mustOffer(env, way)
    const id = ENGINE[way]
    return startSignIn(
        {
            db: env.db,
            ctx: env.ctx,
            source: process.env,
            bin:
                (id === 'claude' ?
                    process.env.MAINTAIN_CLAUDE_BIN
                :   process.env.MAINTAIN_CODEX_BIN) || id,
            patience: env.patience,
            async signedIn() {
                dropKey(env.configDir, id)
                chooseEngine(env.db, id)
                const status = await statusOf(engineEnv(env), id)
                if (!connected(status)) return false
                await use(env, id)
                return true
            },
        },
        id,
    )
}

export const codeOf = (env: QueryEnv, id: string, body: Body): SignIn =>
    giveCode(env, id, body.code)

export const lookAtWay = (env: QueryEnv, id: string): SignIn =>
    lookAtSignIn(env.db, id)

export function stopWay(env: QueryEnv, id: string): { stopped: true } {
    stopSignIn(env.db, id)
    return { stopped: true }
}

const KEYS: {
    engine: EngineId
    maker: string
    shape: RegExp
    ask: string
    headers(key: string): Record<string, string>
}[] = [
    {
        engine: 'claude',
        maker: 'Anthropic',
        shape: /^sk-ant-api[\w-]{10,300}$/,
        ask: 'https://api.anthropic.com/v1/models',
        headers: (key) => ({
            'x-api-key': key,
            'anthropic-version': '2023-06-01',
        }),
    },
    {
        engine: 'codex',
        maker: 'OpenAI',
        shape: /^sk-(?!ant-)[\w-]{10,300}$/,
        ask: 'https://api.openai.com/v1/models',
        headers: (key) => ({ authorization: `Bearer ${key}` }),
    },
]

export async function giveKey(env: QueryEnv, body: Body): Promise<Ai> {
    await mustOffer(env, 'key')
    const key = typeof body.key === 'string' ? body.key.trim() : ''
    rememberSecret(key)
    const kind = KEYS.find(({ shape }) => shape.test(key))
    if (!kind)
        throw new UsageError(
            'This does not look like a key. Copy all of it, from its first letters',
        )
    const { engine, maker } = kind
    const program = await statusOf(engineEnv(env), engine)
    if (!program.installed)
        throw new TransitionError(
            `This key is for ${engineName(engine)}, which is not installed here`,
        )
    const at = process.env.MAINTAIN_KEY_CHECK
    const answer = await env.ctx
        .fetch(at ? `${at}/${engine}` : kind.ask, {
            headers: kind.headers(key),
            redirect: 'error',
            signal: AbortSignal.timeout(20_000),
        })
        .catch(() => null)
    if (answer?.status === 401 || answer?.status === 403)
        throw new UsageError(
            `${maker} refused this key. Make a new one there, then paste it here`,
        )
    if (!answer?.ok)
        throw new TransitionError(
            `${maker} did not answer, so the key was not kept. Try again in a moment`,
        )
    stopSignIn(env.db)
    keepKey(env.configDir, engine, key)
    await use(env, engine)
    return (await aiOf(env)).ai
}
