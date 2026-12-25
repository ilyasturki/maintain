import type { Separation } from '../fix/separation.ts'
import { aiStop, stopPercent } from '../core/allowance.ts'
import { ConfigError } from '../core/errors.ts'
import type { Finding } from '../core/finding.ts'
import { type Lost, isBeingCopied, onlineState } from '../core/online.ts'
import {
    DEFAULT_FIX_LIMITS,
    type FixLimits,
    resolveFixLimits,
    resolvePolicy,
} from '../core/policy.ts'
import { folderGone } from '../core/folder.ts'
import { type App, listApps } from '../core/registry.ts'
import type { Freedom, Policy } from '../core/types.ts'
import { loadGlobalSettings } from '../daemon/global.ts'
import { type Next, nextStep, tierDefaults } from '../fix/eligibility.ts'
import { buildLimits } from '../review/build.ts'
import { usedBefore } from '../agent/select.ts'
import { aiOf, engineName, spareEngine } from './ai.ts'
import { daemonState } from './now.ts'
import type { Ai } from './product.ts'
import type { QueryEnv } from './queries.ts'
import { type When, whenOf } from './when.ts'

export type Later = Extract<Next, { will: 'later' }>

export type Outlook = {
    ai: Ai
    // Null when the app's code can be kept apart from the owner's files.
    separation: Separation | null
    running: boolean
    // Whether one more app could be worked on right now.
    free: boolean
    engine: string
    // For all the apps together; what the user asks for is not counted.
    triesADay: number
    // What to do while the AI is signed out, said after "Waits until you".
    signIn: string
    // Another AI that is signed in, while the one in use is not.
    spare: string | null
    look(finding: Finding): Next
    // Whether its settings could be read.
    readable(appId: string): boolean
    // Why no app of this id can be worked on now, whatever the change; null when it can.
    reach(appId: string): Later | null
    // What a config file lowered it to, when one did.
    freedomOf(app: App): Freedom
}

function reachOf(env: QueryEnv, appId: string): Later | null {
    if (folderGone(env.db, appId)?.stops)
        return { will: 'later', hold: 'gone', until: null, reason: FOLDER_GONE }
    const online = onlineState(env.db, appId)
    if (online?.problem)
        return {
            will: 'later',
            hold: 'unreachable',
            until: online.retryAt,
            reason: LOST[online.problem],
        }
    return isBeingCopied(env.db, env.ctx, appId) ?
            { will: 'later', hold: 'copying', until: null, reason: '' }
        :   null
}

type Terms = { app: App; policy: Policy; limits: FixLimits }

export async function loadOutlook(env: QueryEnv): Promise<Outlook> {
    const [{ ai, separation }, settings] = await Promise.all([
        aiOf(env),
        loadGlobalSettings(env.ctx, env.configDir),
    ])
    const terms = new Map<string, Terms>()
    await Promise.all(
        listApps(env.db).map(async (app) => {
            try {
                const { policy } = await resolvePolicy(
                    env.ctx,
                    app,
                    env.configDir,
                    tierDefaults,
                )
                const limits = await resolveFixLimits(
                    env.ctx,
                    app,
                    env.configDir,
                )
                terms.set(app.id, { app, policy, limits })
            } catch (error) {
                if (!(error instanceof ConfigError)) throw error
            }
        }),
    )
    const engine = engineName(ai.engine)
    const other = ai.connected ? null : await spareEngine(env)
    const signIn =
        `sign in to ${engine}`
        + (usedBefore(env.db) ? ' again' : '')
        + (other ? `, or switch to ${engineName(other)}` : '')
    return {
        ai,
        signIn,
        spare: other && engineName(other),
        separation,
        running: daemonState(env).running,
        free: (env.runner?.working().length ?? 0) < settings.appsAtOnce,
        engine,
        triesADay: Math.max(
            ...(terms.size > 0 ?
                [...terms.values()].map(({ limits }) => limits.dailyAttempts)
            :   [DEFAULT_FIX_LIMITS.dailyAttempts]),
        ),
        freedomOf: (app) =>
            app.focus ?
                (terms.get(app.id)?.policy.freedom ?? app.freedom ?? 'ask')
            :   (app.freedom ?? 'ask'),
        reach: (appId) => reachOf(env, appId),
        readable: (appId) => terms.has(appId),
        look(finding) {
            const known = terms.get(finding.appId)
            if (!known)
                return { will: 'never', reason: 'the app has no settings' }
            const next = nextStep(
                env.db,
                env.ctx.now(),
                known.app,
                finding,
                known.policy,
                finding.fix === 'feature' ?
                    buildLimits(known.limits, settings.review)
                :   known.limits,
                {
                    force: finding.intent === 'fix',
                    review: settings.review,
                    signedIn: ai.connected,
                    sandboxed: separation === null,
                },
            )
            return next.will === 'run' || next.will === 'later' ?
                    (reachOf(env, finding.appId) ?? next)
                :   next
        },
    }
}

const LOST: Record<Lost, string> = {
    unreachable: 'Your app online could not be reached.',
    slow: 'Your app is very large and was not copied in the time it has.',
    gone: 'The main version of your app is no longer where it is kept online.',
    empty: 'Nothing of your app is online yet.',
}

const FOLDER_GONE =
    'Its folder is no longer on this computer, so nothing is done. Put it back where it was, or remove this app.'

export const whenIn = (env: QueryEnv): When =>
    whenOf(env.clock ?? { twelve: false })

const whenWords = (env: QueryEnv, iso: string): string =>
    whenIn(env).at(iso, env.ctx.now().getTime()).replace(/^on /, '')

export function goesOn(env: QueryEnv, until: string | null): string {
    const when = until && whenWords(env, until)
    return when ? `goes on ${when}` : 'goes on as soon as it can'
}

export function holdWords(
    env: QueryEnv,
    outlook: Outlook,
    held: Later,
    what?: string,
): string {
    const { engine } = outlook
    const when = held.until && whenWords(env, held.until)
    const resumes = goesOn(env, held.until)
    switch (held.hold) {
        case 'tries':
            return `Today's ${held.most === 1 ? 'only try is' : `${held.most} tries are`} used up, ${resumes}`
        case 'turn':
            return `The tries left today are for your other apps, ${resumes}`
        case 'changes':
            return `It made its ${held.most === 1 ? 'one change' : `${held.most} changes`} of the day, those waiting for your yes included, ${resumes}`
        case 'money':
            return `Today's amount for ${engine} is spent, ${resumes}`
        case 'share':
            return `${engine} reached the ${stopPercent(env.db)}% you allow, ${resumes}`
        case 'limit':
            return `${engine} reached its limit, ${resumes}`
        case 'part':
            return `It used its part of the week, ${resumes}`
        case 'backoff':
            return `It tries ${what ? `“${what}” ` : ''}again ${when || 'soon'}`
        case 'unreachable':
            return `${held.reason} It tries again ${when}`
        case 'gone':
            return held.reason
        case 'copying':
            return 'Your app is being copied, the first look comes after'
    }
}

export function aiHold(env: QueryEnv): Later | null {
    const stop = aiStop(env.db, env.ctx.now())
    return (
        stop && {
            will: 'later',
            hold: stop.reason === 'daily' ? 'money' : stop.reason,
            until: stop.guessed ? null : stop.until,
            reason: stop.reason,
        }
    )
}
