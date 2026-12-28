import { randomUUID } from 'node:crypto'
import { mkdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import template from '../agent/prompts/say.md' with { type: 'text' }
import { runRecorded } from '../agent/record.ts'
import { render } from '../agent/run.ts'
import { type JsonSchema, validate } from '../agent/schema.ts'
import { engineReady } from '../agent/select.ts'
import { untrusted } from '../agent/untrusted.ts'
import { aiStop, parkAi } from '../core/allowance.ts'
import { BRAND } from '../core/brand.ts'
import { UsageError, UserError } from '../core/errors.ts'
import { TransitionError, getFinding } from '../core/finding.ts'
import { getMeta, isGloballyPaused, setMeta } from '../core/meta.ts'
import { type App, requireApp } from '../core/registry.ts'
import { isSecretFile, redact } from '../core/secrets.ts'
import type { ChangeState } from '../core/types.ts'
import { AGENT_MODEL } from '../fix/agent-step.ts'
import { copyHeld, detachAt } from '../fix/clone.ts'
import type { FixEnv } from '../fix/env.ts'
import { layStill } from '../fix/folder.ts'
import { gitOut } from '../fix/git.ts'
import { type Body, actOnProject, textOf } from './actions.ts'
import { aiOf } from './ai.ts'
import { changeOf, summaryOf } from './change.ts'
import { requireProject } from './home.ts'
import { fixEnv } from './now.ts'
import { type Outlook, loadOutlook, whenIn } from './outlook.ts'
import type { Change, Said } from './product.ts'
import type { QueryEnv } from './queries.ts'
import { isPlain } from './sentences.ts'

const MOST_WRITTEN = 4000
const MOST_BACK = 500
const SAY_USD = 0.1
const SAY_MS = 45_000
const KEPT = 5
const MOST_CHANGES = 30

type Harm = 'erases' | 'exposes' | 'payments' | 'none'

const REFUSED: Record<Harm, string> = {
    erases: `That would erase what your customers gave your app, and it could not be got back, so ${BRAND} does not do it. Whoever looks after your app’s data can, after saving a copy of it.`,
    exposes: `That would let people see what your customers gave your app, so ${BRAND} does not do it. You decide who may see it, with someone who looks after your app’s data.`,
    payments: `That would stop your customers from paying you, so ${BRAND} does not do it. You can do it yourself where your payments are set up, or ask the company that takes them.`,
    none: `That could harm your customers or your income, so ${BRAND} does not do it. Someone who looks after your app can.`,
}

const SCHEMA: JsonSchema = {
    type: 'object',
    additionalProperties: false,
    required: ['kind', 'text', 'harm'],
    properties: {
        kind: { type: 'string', enum: ['answer', 'request', 'dangerous'] },
        text: { type: 'string' },
        harm: { type: 'string', enum: Object.keys(REFUSED) },
    },
}

type Sorted = {
    kind: 'answer' | 'request' | 'dangerous'
    text: string
    harm: Harm
}

const LINK = /https?:\/\/\S+|www\.\S+|[\w.+-]+@[\w-]+\.\w+/gi

// What the AI wrote, when it may be shown to the person as it is.
function shown(said: string, written: string): string | null {
    const text = said.replace(/\s+/g, ' ').trim()
    return (
            text
                && text.length <= MOST_BACK
                && isPlain(text)
                && redact(text) === text
                && (text.match(LINK) ?? []).every((link) =>
                    written.includes(link),
                )
        ) ?
            text
        :   null
}

const STATES: Record<ChangeState, string> = {
    planned: 'not started',
    working: 'being made now',
    question: 'waits for an answer from the owner',
    ready: 'made, not online, waits for the owner to say yes',
    'going-online': 'being put online',
    online: 'online',
    undoing: 'being undone',
    failed: 'tried, and it did not work',
    undone: 'undone, no longer online',
    refused: 'the owner said no',
    tried: 'tried, and nothing was changed',
}

function changesOf(env: QueryEnv, app: App, outlook: Outlook): string[] {
    return env.db
        .query<{ id: string }, [string]>(
            'SELECT id FROM findings WHERE app_id = ?',
        )
        .all(app.id)
        .map(({ id }) => getFinding(env.db, id)!)
        .filter((found) => found.state !== 'resolved' || found.mergedSha)
        .map((found) => summaryOf(env, found, outlook))
        .sort((a, b) => b.at.localeCompare(a.at))
        .slice(0, MOST_CHANGES)
        .map(({ what, why, state, at, failure, next }) =>
            [
                `- ${at.slice(0, 10)}, ${STATES[state]}: ${what}`,
                why,
                failure && `${failure.sentence} ${failure.next}`,
                next,
            ]
                .filter(Boolean)
                .join(' | '),
        )
}

async function knownOf(
    env: QueryEnv,
    app: App,
    about: Change | null,
): Promise<string> {
    const [outlook, { ai }] = await Promise.all([loadOutlook(env), aiOf(env)])
    const changes = changesOf(env, app, outlook)
    return [
        `Now: ${env.ctx.now().toISOString()}`,
        `App: ${app.name}`,
        `Job chosen for it: ${app.focus ?? 'none yet, so nothing is worked on'}`,
        `Paused: ${isGloballyPaused(env.db) || app.paused ? 'yes' : 'no'}`,
        ...(app.rules?.length ?
            [`The owner's rules: ${app.rules.join(' ; ')}`]
        :   []),
        `The AI that does the work: ${ai.engine === 'codex' ? 'Codex, by OpenAI' : 'Claude, by Anthropic'} (${ai.model})${ai.plan ? `, plan ${ai.plan}` : ''}`,
        ai.billing === 'key' ?
            `Paid by the owner's own key: at most ${ai.dailyUsd} US dollars a day, ${ai.spentTodayUsd} spent today`
        :   `Paid by the owner's subscription. Used this week: ${ai.usedPercent ?? 'unknown'} %. ${BRAND} stops at ${ai.stopAtPercent} %`,
        `Price of ${BRAND}: it gives no price for itself yet`,
        'Changes, newest first:',
        ...(changes.length > 0 ? changes : ['- none yet']),
        ...(about ?
            [
                'The message is about this change, which the owner is looking at:',
                `- ${STATES[about.state]}: ${about.what} | ${about.why} | ${about.proof ?? 'nothing was checked'} | ${about.ifItGoesWrong}`,
                ...(about.warning ? [`- ${about.warning}`] : []),
                ...(about.seen ? [`- ${about.seen}`] : []),
                ...about.kept.map((line) => `- ${line}`),
            ]
        :   []),
    ].join('\n')
}

const laying = new Map<string, Promise<string>>()

async function laid(env: FixEnv, app: App, dir: string): Promise<string> {
    const head = await copyHeld(env, app, dir)
    await detachAt(env, dir, head)
    const still = await layStill(env, dir, head)
    const files = await gitOut(env, dir, [
        'ls-tree',
        '-r',
        '-z',
        '--name-only',
        head,
    ])
    for (const file of files.split('\0'))
        if (file && isSecretFile(file))
            rmSync(join(still, file), { recursive: true, force: true })
    return still
}

// A folder with the app's code and none of its secret files, empty when it cannot be laid.
function codeOf(env: FixEnv, app: App): Promise<string> {
    const dir = join(env.home, 'say', app.id)
    const turn = (laying.get(dir) ?? Promise.resolve(''))
        .then(() => laid(env, app, dir))
        .catch((error: unknown) => {
            env.ctx.log('warn', `the code could not be read: ${String(error)}`)
            mkdirSync(`${dir}.none`, { recursive: true })
            return `${dir}.none`
        })
    laying.set(dir, turn)
    return turn
}

const KEPT_BY_YOU = 'Your words are not lost: send them again'

async function sort(
    env: QueryEnv,
    app: App,
    text: string,
    about: Change | null,
): Promise<Sorted> {
    const { db, ctx } = env
    const asked = fixEnv(env)
    const limited = (until: string | null): never => {
        const when = until && whenIn(env).at(until, ctx.now().getTime())
        throw new TransitionError(
            `The AI has reached its limit, so this was not read. ${KEPT_BY_YOU} ${when ?? 'later'}.`,
        )
    }
    const signedOut = (): never => {
        throw new TransitionError(
            `The AI is signed out, so this was not read. ${KEPT_BY_YOU} once it is signed in.`,
        )
    }
    const stop = aiStop(db, ctx.now())
    if (stop) limited(stop.guessed ? null : stop.until)
    if (!(await engineReady(asked))) signedOut()
    const [known, cwd] = await Promise.all([
        knownOf(env, app, about),
        codeOf(asked, app),
    ])
    const result = await runRecorded<Sorted>(
        asked,
        {
            appId: app.id,
            ...(about ? { changeId: about.id } : {}),
            purpose: 'say',
        },
        {
            cwd,
            prompt: render(template, {
                known: untrusted(known, 20_000),
                message: untrusted(text, MOST_WRITTEN),
            }),
            schema: SCHEMA,
            budgetUsd: SAY_USD,
            timeoutMs: asked.agentTimeoutMs ?? SAY_MS,
            access: 'read',
            model: AGENT_MODEL,
        },
    )
    if (result.limited) {
        const until = parkAi(db, result.limitResetAt, ctx.now())
        limited(result.limitResetAt ? until : null)
    }
    const sorted = result.structured
    if (!result.ok || !sorted || validate(SCHEMA, sorted)) {
        if (
            result.done.failure === 'signed-out'
            || !(await engineReady(asked, true))
        )
            signedOut()
        ctx.log('warn', `what was written was not sorted: ${result.error}`)
        throw new TransitionError(
            `The AI did not answer, so this was not read. ${KEPT_BY_YOU}.`,
        )
    }
    return sorted
}

type Held = { token: string; text: string }

const heldKey = (appId: string): string => `said:${appId}`

const heldOf = (env: QueryEnv, appId: string): Held[] =>
    JSON.parse(getMeta(env.db, heldKey(appId)) ?? '[]') as Held[]

function hold(env: QueryEnv, appId: string, text: string): string {
    const token = randomUUID()
    setMeta(
        env.db,
        heldKey(appId),
        JSON.stringify([...heldOf(env, appId), { token, text }].slice(-KEPT)),
    )
    return token
}

// The work is told which change was in front of them, when there is room.
function asAsked(text: string, about: Change | null): string {
    const told = about ? `${text}\n\nAbout: “${about.what}”` : text
    return told.length > MOST_WRITTEN ? text : told
}

export async function say(
    env: QueryEnv,
    id: string,
    body: Body,
): Promise<Said> {
    requireProject(env, id)
    const app = requireApp(env.db, id)
    const text = textOf(body, 'text', 'Write something first')
    if (text.length > MOST_WRITTEN)
        throw new UsageError(
            `That is longer than ${BRAND} takes at once. Cut it shorter, or send it in parts`,
        )
    let about: Change | null = null
    if (body.about !== undefined && body.about !== null) {
        const found = getFinding(env.db, String(body.about))
        if (found?.appId !== app.id)
            throw new UserError('This change does not exist')
        about = await changeOf(env, found.id)
    }
    const sorted = await sort(env, app, text, about)
    if (sorted.kind === 'dangerous' || sorted.harm !== 'none')
        return { kind: 'refused', text: REFUSED[sorted.harm] ?? REFUSED.none }
    const back = shown(sorted.text, text)
    if (sorted.kind === 'answer')
        return {
            kind: 'answer',
            text:
                back
                ?? 'That could not be answered in plain words. Ask it another way.',
        }
    return {
        kind: 'repeat',
        text: back ?? `You want this done: “${text.slice(0, MOST_BACK)}”`,
        token: hold(env, app.id, asAsked(text, about)),
    }
}

export async function startSaid(
    env: QueryEnv,
    id: string,
    body: Body,
): Promise<Change> {
    requireProject(env, id)
    const app = requireApp(env.db, id)
    const token = textOf(body, 'token', 'Write what you would like first')
    const held = heldOf(env, app.id)
    const said = held.find((each) => each.token === token)
    if (!said)
        throw new TransitionError(
            'This was started already, or it is too old. Write it again',
        )
    // Kept for another try when the app has no job yet.
    if (app.focus)
        setMeta(
            env.db,
            heldKey(app.id),
            JSON.stringify(held.filter((each) => each !== said)),
        )
    return (await actOnProject(env, app.id, 'ask', {
        text: said.text,
    })) as Change
}
