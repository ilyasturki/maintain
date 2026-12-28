import { SETTING_NAME, dropSettings, setSetting } from '../fix/settings.ts'
import { lookAgain } from '../fix/starts.ts'
import { setStopPercent } from '../core/allowance.ts'
import {
    answerQuestion,
    createRequest,
    getChange,
    openQuestion,
    patchChange,
    recordState,
    stopWork,
} from '../core/changes.ts'
import type { Ctx } from '../core/ctx.ts'
import type { Db } from '../core/db.ts'
import { sendingOf } from '../core/sending.ts'
import { UsageError } from '../core/errors.ts'
import {
    type Finding,
    TransitionError,
    setIntent,
    transition,
} from '../core/finding.ts'
import { recordRunEvent } from '../core/live.ts'
import { dropWhy, keepWhy } from '../core/whys.ts'
import { forgetYeses } from '../core/yes.ts'
import { setGlobalPause } from '../core/meta.ts'
import {
    type App,
    setFocus,
    setFreedom,
    setPaused,
    setRules,
    removeApp,
    typeUrl,
    webAddress,
} from '../core/registry.ts'
import {
    FOCUSES,
    FREEDOMS,
    type Focus,
    type Freedom,
    type Intent,
} from '../core/types.ts'
import {
    canStop,
    canUndo,
    changeOf,
    isIdea,
    isWorkedOn,
    madeOf,
    requireChange,
    shownState,
} from './change.ts'
import { setDailyUsd } from './ai.ts'
import { bringHome } from '../fix/bring.ts'
import { followFolders } from '../fix/deliver.ts'
import { ENDINGS } from '../fix/endings.ts'
import { homeOf, projectOf, requireProject } from './home.ts'
import { actNow } from './now.ts'
import type { Change, Home, Project, Together } from './product.ts'
import type { QueryEnv } from './queries.ts'
import { isMadeAnew } from './sentences.ts'

const OPENING_MS = 8000

export async function mustOpen(ctx: Ctx, url: string): Promise<void> {
    try {
        const response = await ctx.fetch(url, {
            redirect: 'manual',
            signal: AbortSignal.timeout(OPENING_MS),
        })
        await response.body?.cancel()
    } catch {
        throw new TransitionError(
            `${new URL(url).host} could not be opened. Correct it, or keep it as it is`,
        )
    }
}

export type Body = Record<string, unknown>

export function textOf(body: Body, key: string, missing: string): string {
    const value = body[key]
    if (typeof value !== 'string' || !value.trim())
        throw new UsageError(missing)
    return value.trim()
}

function reasonOf(body: Body): string | undefined {
    const { reason } = body
    if (reason === undefined || reason === null) return undefined
    if (typeof reason !== 'string' || reason.length > 300)
        throw new UsageError('Keep the reason under 300 characters')
    return reason.trim() || undefined
}

export function focusOf(body: Body): Focus {
    if (!FOCUSES.includes(body.focus as Focus))
        throw new UsageError('Choose a job: maintain, fix or build')
    return body.focus as Focus
}

export function freedomOf(body: Body): Freedom {
    if (!FREEDOMS.includes(body.freedom as Freedom))
        throw new UsageError(
            'Choose how much it may do alone: ask, small or everything',
        )
    return body.freedom as Freedom
}

type ProjectAction = (
    env: QueryEnv,
    app: App,
    body: Body,
) => void | Promise<void>

const PROJECT: Record<string, ProjectAction> = {
    async folder(env, app) {
        await bringHome(env, app)
        await followFolders(env, app.id)
    },
    start(env, app, body) {
        setFocus(env.db, env.ctx, app, focusOf(body))
        if (app.paused) setPaused(env.db, env.ctx, app, false)
    },
    focus: (env, app, body) =>
        void setFocus(env.db, env.ctx, app, focusOf(body)),
    freedom: (env, app, body) =>
        void setFreedom(env.db, env.ctx, app, freedomOf(body)),
    rules(env, app, { rules }) {
        if (!Array.isArray(rules) || rules.some((r) => typeof r !== 'string'))
            throw new UsageError('Write one rule per line')
        setRules(env.db, env.ctx, app, rules as string[])
    },
    async url(env, app, { url, sure }) {
        if (url !== null && typeof url !== 'string')
            throw new UsageError('This is not a web address')
        const given = webAddress(url)
        if (given && sure !== true) await mustOpen(env.ctx, given)
        typeUrl(env.db, app, given)
    },
    setting(env, app, { name, value }) {
        if (typeof name !== 'string' || !SETTING_NAME.test(name))
            throw new UsageError(
                'Write the name of the setting in capital letters, as the app spells it',
            )
        if (typeof value !== 'string' || value.length > 8000)
            throw new UsageError('Write the value of the setting')
        setSetting(env.home, app.id, name, value.trim())
        lookAgain(env.db, app.id)
    },
    pause: (env, app) => void setPaused(env.db, env.ctx, app, true),
    resume: (env, app) => void setPaused(env.db, env.ctx, app, false),
}

// Every open page reads again as soon as one of them changes something.
const tell = (env: QueryEnv, appId: string | null, sentence: string): void =>
    void recordRunEvent(env.db, {
        ts: env.ctx.now().toISOString(),
        appId,
        kind: 'state',
        sentence,
    })

export const PROJECT_ACTIONS = ['ask', ...Object.keys(PROJECT)]

export async function askFor(
    env: QueryEnv,
    app: App,
    text: string,
    about?: string,
): Promise<Change> {
    if (!app.focus) throw new TransitionError('Choose a job for this app first')
    const change = createRequest(env.db, app.id, text, env.ctx.now(), about)
    const asked = await changeOf(env, change)
    env.runner?.nudge(app.id)
    return asked
}

export async function actOnProject(
    env: QueryEnv,
    id: string,
    action: string,
    body: Body,
): Promise<Project | Change> {
    const app = requireProject(env, id)
    if (action === 'ask')
        return askFor(
            env,
            app,
            textOf(body, 'text', 'Write what you would like first'),
        )
    await PROJECT[action]?.(env, app, body)
    tell(env, app.id, 'Changed by you')
    env.runner?.nudge(app.id)
    return projectOf(env, app.id)
}

const ENDING_MS = 20_000

function takeBackYeses(db: Db, appId: string, now: Date): void {
    forgetYeses(db, appId)
    const asked = db
        .query<{ id: string }, [string]>(
            "SELECT id FROM findings WHERE app_id = ? AND intent = 'approve'",
        )
        .all(appId)
    for (const { id } of asked) setIntent(db, id, null, { actor: 'user', now })
}

export async function removeProject(
    env: QueryEnv,
    id: string,
): Promise<{ removed: true }> {
    const app = requireProject(env, id)
    if (isWorkedOn(env, app.id)) {
        takeBackYeses(env.db, app.id, env.ctx.now())
        setPaused(env.db, env.ctx, app, true)
        env.runner?.nudge(app.id)
        const until = Date.now() + ENDING_MS
        while (isWorkedOn(env, app.id) && Date.now() < until)
            await Bun.sleep(100)
        if (isWorkedOn(env, app.id))
            throw new TransitionError(
                `${app.name} is paused, and its work is still ending. Remove it again in a minute`,
            )
    }
    removeApp(env.db, env.ctx, app)
    dropSettings(env.home, app.id)
    tell(env, null, 'Changed by you')
    env.runner?.nudge()
    return { removed: true }
}

const refuseWith = (message: string): never => {
    throw new TransitionError(message)
}

const TOO_LATE =
    'It is being sent online, or is there already. It is too late to stop it'

function intend(
    env: QueryEnv,
    finding: Finding,
    intent: Intent,
    reason?: string,
): void {
    const now = env.ctx.now()
    patchChange(env.db, finding.id, { failure: null, failureNext: null })
    setIntent(env.db, finding.id, intent, { actor: 'user', now, reason })
    recordState(env.db, finding.id, now)
    void actNow(env, finding.id).catch((error: unknown) =>
        env.ctx.log('error', `${intent}: ${String(error)}`),
    )
}

type ChangeAction = (env: QueryEnv, finding: Finding, body: Body) => void

const CHANGE: Record<string, ChangeAction> = {
    accept(env, finding) {
        if (!isIdea(finding, getChange(env.db, finding.id)))
            refuseWith('This is not an idea waiting for your answer')
        const now = env.ctx.now()
        patchChange(env.db, finding.id, { acceptedAt: now.toISOString() })
        recordState(env.db, finding.id, now)
        env.runner?.nudge(finding.appId)
    },
    refuse(env, finding, body) {
        const reason = reasonOf(body)
        const state = shownState(env, finding)
        if (canStop(env.db, finding, state))
            refuseWith('It is being worked on. Stop it first')
        if (sendingOf(env.db, finding.id)) refuseWith(TOO_LATE)
        if (
            ['online', 'going-online', 'undoing'].includes(state)
            || canUndo(env.db, finding, state, env.ctx.now())
        )
            refuseWith('It is online or on its way. Undo it instead')
        if (state === 'refused') refuseWith('You said no to this already')
        if (finding.state === 'proposed')
            return intend(env, finding, 'reject', reason)
        keepWhy(env.db, finding.id, reason ?? '')
        const now = env.ctx.now()
        transition(env.db, finding.id, 'dismissed', {
            actor: 'user',
            now,
            reason,
        })
        patchChange(env.db, finding.id, {
            refusedAt: now.toISOString(),
            failure: null,
            failureNext: null,
        })
        recordState(env.db, finding.id, now)
    },
    why(env, finding, body) {
        if (shownState(env, finding) !== 'refused')
            refuseWith('Say why once you have said no to it')
        const said = textOf(body, 'text', 'Write why in one line first')
        if (said.length > 300)
            throw new UsageError('Keep it under 300 characters')
        if (body.always !== true) return keepWhy(env.db, finding.id, said)
        const app = requireProject(env, finding.appId)
        const line = said.replace(/\s+/g, ' ')
        if (!app.rules?.includes(line))
            setRules(env.db, env.ctx, app, [...(app.rules ?? []), line])
        dropWhy(env.db, finding.id, line)
        env.runner?.nudge(app.id)
    },
    stop(env, finding) {
        // Stopped already, while the checks under way have yet to end.
        if (finding.intent === 'reject') return
        const state = shownState(env, finding)
        if (sendingOf(env.db, finding.id)) refuseWith(TOO_LATE)
        if (state === 'online')
            refuseWith(
                canUndo(env.db, finding, state, env.ctx.now()) ?
                    'It is online already. Undo it instead'
                :   'It is online already',
            )
        if (!canStop(env.db, finding, state))
            refuseWith('Nobody is working on it right now')
        tell(env, finding.appId, 'Stopped by you')
        // On its way online: the yes becomes a no, which also closes what was proposed.
        if (finding.state === 'proposed') return intend(env, finding, 'reject')
        stopWork(env.db, finding.id, env.ctx.now())
        env.runner?.nudge(finding.appId)
    },
    answer(env, finding, body) {
        if (!Number.isInteger(body.questionId))
            throw new UsageError('Say which question this answers')
        const answer = textOf(body, 'answer', 'Choose or write an answer first')
        if (answer.length > 2000)
            throw new UsageError('Keep the answer under 2000 characters')
        answerQuestion(
            env.db,
            finding.id,
            body.questionId as number,
            answer,
            env.ctx.now(),
        )
        env.runner?.nudge(finding.appId)
    },
    online(env, finding, { made }) {
        if (shownState(env, finding) !== 'ready')
            refuseWith('This change is not waiting to go online')
        if (made !== undefined && made !== madeOf(env.db, finding.id))
            refuseWith(
                'It was made again since you opened it. Look at it again',
            )
        intend(env, finding, 'approve')
    },
    undo(env, finding, body) {
        if (finding.intent === 'undo') refuseWith('It is being undone already')
        const state = shownState(env, finding)
        if (!canUndo(env.db, finding, state, env.ctx.now()))
            refuseWith(
                'This change cannot be undone here. Ask for the opposite change',
            )
        intend(env, finding, 'undo', reasonOf(body))
    },
    retry(env, finding) {
        const state = shownState(env, finding)
        if (openQuestion(env.db, finding.id))
            refuseWith('Answer its question first')
        if (
            !['failed', 'tried', 'undone', 'refused'].includes(state)
            || finding.intent
        )
            refuseWith('There is nothing to try again here')
        const now = env.ctx.now()
        if (finding.state === 'dismissed' || finding.state === 'reverted')
            transition(env.db, finding.id, 'open', { actor: 'user', now })
        intend(env, finding, 'fix')
    },
}

export const CHANGE_ACTIONS = Object.keys(CHANGE)

export async function actOnChange(
    env: QueryEnv,
    id: string,
    action: string,
    body: Body,
): Promise<Change> {
    CHANGE[action]?.(env, requireChange(env.db, id), body)
    return changeOf(env, id)
}

const MOST_TOGETHER = 500

export function actTogether(env: QueryEnv, { ids, made = {} }: Body): Together {
    if (typeof made !== 'object' || made === null)
        throw new UsageError('Say what the page showed of each change')
    const shown = made as Record<string, unknown>
    if (
        !Array.isArray(ids)
        || ids.length === 0
        || ids.length > MOST_TOGETHER
        || ids.some((id) => typeof id !== 'string')
    )
        throw new UsageError('Choose at least one app')
    const findings = [...new Set(ids as string[])].map((id) =>
        requireChange(env.db, id),
    )
    const refused: Together['refused'] = []
    for (const finding of findings)
        try {
            const change = getChange(env.db, finding.id)
            if (
                isMadeAnew(env.db, change)
                || change.failure === ENDINGS.looksDifferent.failure
            )
                refuseWith('It is not as it was shown')
            CHANGE.online?.(env, finding, { made: shown[finding.id] })
        } catch (error) {
            if (!(error instanceof TransitionError)) throw error
            refused.push({
                projectId: finding.appId,
                sentence: 'It changed in the meantime',
            })
        }
    return { done: findings.length - refused.length, refused }
}

export async function pauseAll(env: QueryEnv, paused: boolean): Promise<Home> {
    setGlobalPause(env.db, paused, env.ctx.now())
    tell(env, null, paused ? 'Paused by you' : 'Going on')
    env.runner?.nudge()
    return homeOf(env)
}

export async function setDaily(env: QueryEnv, body: Body): Promise<Home> {
    await setDailyUsd(env, body.usd)
    tell(env, null, 'Changed by you')
    env.runner?.nudge()
    return homeOf(env)
}

export async function setStop(env: QueryEnv, body: Body): Promise<Home> {
    setStopPercent(env.db, body.percent)
    tell(env, null, 'Changed by you')
    env.runner?.nudge()
    return homeOf(env)
}
