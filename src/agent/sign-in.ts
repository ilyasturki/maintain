import { randomUUID } from 'node:crypto'
import type { Ctx } from '../core/ctx.ts'
import type { Db } from '../core/db.ts'
import { UsageError, UserError } from '../core/errors.ts'
import { TransitionError } from '../core/finding.ts'
import { CLAUDE_ENV } from './claude.ts'
import { CODEX_ENV } from './codex.ts'
import type { EngineId } from './engine.ts'
import { type SourceEnv, allowedEnv } from './stream.ts'

export type SignInStep = 'waiting' | 'checking' | 'done' | 'failed'

export type SignIn = {
    // Known only to the page that asked: a code is taken from no other.
    attempt: string
    engine: EngineId
    step: SignInStep
    link: string
    // What the person types on that page; null when that page gives them one instead.
    code: string | null
    sentence: string | null
}

export type Patience = {
    link: number
    // A phone puts the page to sleep while the person is on the other one.
    silent: number
    // A reload leaves the page and is back at once.
    leaving: number
    checking: number
    whole: number
}

const PATIENCE: Patience = {
    link: 30_000,
    silent: 10 * 60_000,
    leaving: 10_000,
    checking: 60_000,
    whole: 15 * 60_000,
}

type Way = {
    name: string
    maker: string
    args: string[]
    out: string[]
    env: readonly string[]
    hosts: RegExp
    code: RegExp | null
}

const WAYS: Record<EngineId, Way> = {
    claude: {
        name: 'Claude',
        maker: 'Anthropic',
        args: ['auth', 'login'],
        out: ['auth', 'logout'],
        env: CLAUDE_ENV,
        hosts: /(^|\.)(claude\.ai|claude\.com|anthropic\.com)$/,
        code: null,
    },
    codex: {
        name: 'ChatGPT',
        maker: 'OpenAI',
        args: ['login', '--device-auth'],
        out: ['logout'],
        env: CODEX_ENV,
        hosts: /(^|\.)(openai\.com|chatgpt\.com)$/,
        code: /^[A-Z0-9]{4,}-[A-Z0-9]{4,}$/,
    },
}

type Running = {
    told: SignIn
    give: ((code: string) => void) | null
    end(sentence: string): void
    heard(): void
    left(): void
}

const running = new WeakMap<Db, Running>()

// eslint-disable-next-line no-control-regex
const COLOUR = /\x1b\[[0-9;]*m/g

function isTheirs(link: string, hosts: RegExp): boolean {
    const url = URL.parse(link)
    return (
        url?.protocol === 'https:'
        && !url.username
        && !url.port
        && hosts.test(url.hostname)
    )
}

export type SignInEnv = {
    db: Db
    ctx: Ctx
    source: SourceEnv
    bin: string
    patience?: Partial<Patience>
    // The program ended well: whether it is signed in now, kept only if `wanted` still says so.
    signedIn(wanted: () => boolean): Promise<boolean>
    over?(): void
}

const SHORT_WAIT = 'Try again in a moment'

export async function startSignIn(
    env: SignInEnv,
    engine: EngineId,
): Promise<SignIn> {
    running.get(env.db)?.end('This sign-in was started again elsewhere')
    const way = WAYS[engine]
    const patience = { ...PATIENCE, ...env.patience }
    const over = new AbortController()
    const { promise, resolve } = Promise.withResolvers<void>()
    const told: SignIn = {
        attempt: randomUUID(),
        engine,
        step: 'waiting',
        link: '',
        code: null,
        sentence: null,
    }
    const timers: Record<string, Timer> = {}
    const giveUpIn = (what: string, ms: number, sentence: string): void => {
        clearTimeout(timers[what])
        timers[what] = setTimeout(() => entry.end(sentence), ms)
    }
    const settle = (step: 'done' | 'failed', sentence: string | null): void => {
        if (told.step === 'done' || told.step === 'failed') return
        Object.assign(told, { step, sentence, code: null })
        entry.give = null
        Object.values(timers).forEach(clearTimeout)
        resolve()
    }
    const endUnseen = (ms: number): void => {
        if (told.step === 'waiting' || told.step === 'checking')
            giveUpIn('silent', ms, 'This sign-in was left. Start again')
    }
    const entry: Running = {
        told,
        give: null,
        end(sentence) {
            settle('failed', sentence)
            over.abort()
        },
        heard: () => endUnseen(patience.silent),
        left: () => endUnseen(patience.leaving),
    }
    running.set(env.db, entry)
    entry.heard()
    giveUpIn('link', patience.link, `${way.name} did not answer. ${SHORT_WAIT}`)
    const ready = (): void => {
        clearTimeout(timers.link)
        resolve()
    }
    const onLine = (line: string): void => {
        const text = line.replace(COLOUR, '').trim()
        if (!told.link && /^https?:\/\/\S+$/.test(text)) {
            if (!isTheirs(text, way.hosts))
                return entry.end(
                    `${way.name} gave an address that is not one of ${way.maker}, so it was not opened`,
                )
            told.link = text
            if (!way.code) ready()
        } else if (told.link && !told.code && way.code?.test(text)) {
            told.code = text
            ready()
        }
    }
    void env.ctx
        .exec(env.bin, way.args, {
            cleanEnv: true,
            // The page opens the address: a browser started here may be on another machine.
            env: { ...allowedEnv(env.source, way.env), BROWSER: 'true' },
            group: true,
            graceMs: 1000,
            timeoutMs: patience.whole,
            signal: over.signal,
            onLine,
            onInput: (write) => {
                if (way.code) return
                entry.give = (code) => {
                    told.step = 'checking'
                    write(`${code}\n`)
                    giveUpIn(
                        'checking',
                        patience.checking,
                        `${way.name} did not answer. Start again`,
                    )
                }
            },
        })
        .then(async (result) => {
            clearTimeout(timers.checking)
            if (result.missing)
                return entry.end(`${way.name} is not installed here`)
            if (result.timedOut)
                return entry.end('This sign-in took too long. Start again')
            if (result.code === 0 && told.step !== 'failed') {
                told.step = 'checking'
                if (await env.signedIn(() => told.step === 'checking'))
                    return settle('done', null)
            }
            entry.end(
                told.step === 'checking' ?
                    `${way.name} did not accept this sign-in. Start again for a new one`
                :   `${way.name} ended this sign-in. Start again`,
            )
        })
        // What it printed holds the address and the code: only that it failed is told.
        .catch(() => entry.end(`${way.name} did not start. ${SHORT_WAIT}`))
        .finally(() => env.over?.())
    await promise
    if (told.step === 'failed') {
        if (running.get(env.db) === entry) running.delete(env.db)
        throw new TransitionError(told.sentence as string)
    }
    return { ...told }
}

function wanted(db: Db, attempt: string): Running {
    const entry = running.get(db)
    if (!entry || entry.told.attempt !== attempt)
        throw new UserError('This sign-in is over. Start again')
    return entry
}

export function lookAtSignIn(db: Db, attempt: string): SignIn {
    const entry = wanted(db, attempt)
    entry.heard()
    return { ...entry.told }
}

export function giveCode(db: Db, attempt: string, code: unknown): SignIn {
    const entry = wanted(db, attempt)
    if (entry.told.step !== 'waiting' || !entry.give)
        throw new TransitionError('This sign-in waits for no code')
    const text = typeof code === 'string' ? code.trim() : ''
    if (!/^[\w.~-]+#[\w.~-]+$/.test(text) || text.length > 2000)
        throw new UsageError('This is not the whole code. Copy all of it')
    entry.give(text)
    return { ...entry.told }
}

export const leaveSignIn = (db: Db, attempt: string): void =>
    wanted(db, attempt).left()

// Ends what the program keeps of a sign-in, for whatever else uses it too.
export async function forgetSignIn(
    env: Pick<SignInEnv, 'ctx' | 'source' | 'bin'>,
    engine: EngineId,
): Promise<void> {
    const way = WAYS[engine]
    await env.ctx.exec(env.bin, way.out, {
        cleanEnv: true,
        env: allowedEnv(env.source, way.env),
        timeoutMs: 20_000,
    })
}

export function stopSignIn(db: Db, attempt?: string): void {
    const entry = running.get(db)
    if (!entry || (attempt && entry.told.attempt !== attempt)) return
    entry.end('This sign-in was stopped')
    running.delete(db)
}
