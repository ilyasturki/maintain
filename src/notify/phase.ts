import { BRAND } from '../core/brand.ts'
import type { Ctx } from '../core/ctx.ts'
import type { Db } from '../core/db.ts'
import { getMeta, setMeta } from '../core/meta.ts'
import { resolvePolicy } from '../core/policy.ts'
import { listApps } from '../core/registry.ts'
import {
    DAY_MS,
    type GlobalSettings,
    type NotifySettings,
} from '../core/settings.ts'
import { loadGlobalSettings } from '../daemon/global.ts'
import type { Phase } from '../daemon/types.ts'
import type { Tier } from '../core/types.ts'
import { type Send, deliver, channelNames } from './channels.ts'
import { baselineOf, markBaselines, newlyWatched } from './baseline.ts'
import { type Digest, buildDigest } from './digest.ts'
import { queueImmediate } from './immediate.ts'
import {
    type Pending,
    drop,
    enqueue,
    pending,
    recordAttempt,
} from './outbox.ts'
import { listening, noteTrouble, queueMorning, reach } from './reach.ts'
import { lastEvent } from './told.ts'
import { watchedFromPage } from '../core/prod-config.ts'
import type { Message } from './types.ts'

const pad = (n: number): string => String(n).padStart(2, '0')

function localDay(now: Date): string {
    return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`
}

const GIVE_UP_AFTER_MS = 2 * DAY_MS
const HEARTBEAT_EVERY_MS = 7 * DAY_MS

export function digestFromState(
    db: Db,
    settings: GlobalSettings,
    tierOf: (appId: string) => Tier = () => 'side',
    after = 0,
): Digest | null {
    const sinceIso = getMeta(db, 'digest_at')
    return buildDigest(db, {
        cursor: Math.max(Number(getMeta(db, 'digest_cursor') ?? 0), after),
        sinceIso,
        baseUrl: settings.baseUrl,
        newApps: newlyWatched(db, sinceIso),
        baselineOf: (appId) => baselineOf(db, appId),
        tierOf,
    })
}

function waitingFor(db: Db): string {
    const n =
        db
            .query<{ n: number }, []>(
                "SELECT COUNT(*) AS n FROM findings WHERE state IN ('proposed', 'needs_you', 'gave_up')",
            )
            .get()?.n ?? 0
    if (n === 0) return 'Nothing needs you.'
    return n === 1 ? '1 thing waits for you.' : `${n} things wait for you.`
}

export function queueDigest(
    db: Db,
    settings: GlobalSettings,
    now: Date,
    tierOf: (appId: string) => Tier = () => 'side',
): 'digest' | 'heartbeat' | 'nothing' {
    const unsent = Number(getMeta(db, 'no_channel_cursor') ?? 0)
    const digest = digestFromState(db, settings, tierOf, unsent)
    const firstPush = getMeta(db, 'last_push_at') === null
    const maxEvent =
        db
            .query<{ id: number | null }, []>(
                'SELECT MAX(id) AS id FROM events',
            )
            .get()?.id ?? 0
    setMeta(db, 'digest_cursor', String(digest?.lastEventId ?? maxEvent))
    setMeta(db, 'digest_at', now.toISOString())
    if (digest) {
        setMeta(db, 'digest_day', localDay(now))
        enqueue(db, digest.message, now)
        setMeta(db, 'last_push_at', now.toISOString())
        return 'digest'
    }
    const lastPush = getMeta(db, 'last_push_at')
    if (
        settings.notify.heartbeat
        && (!lastPush
            || now.getTime() - Date.parse(lastPush) >= HEARTBEAT_EVERY_MS)
    ) {
        const apps = listApps(db).length
        const message: Message = {
            kind: 'heartbeat',
            title: `${BRAND} is running`,
            body: `Looking after ${apps} app${apps === 1 ? '' : 's'}. ${waitingFor(db)}`,
            link: settings.baseUrl ? `${settings.baseUrl}/` : null,
            priority: 'min',
            sections: {},
        }
        enqueue(db, message, now)
        setMeta(db, 'last_push_at', now.toISOString())
        if (!firstPush) setMeta(db, 'digest_day', localDay(now))
        return 'heartbeat'
    }
    setMeta(db, 'digest_day', localDay(now))
    return 'nothing'
}

// When the next summary leaves, or null when there is nothing to tell.
export function summaryAt(
    db: Db,
    settings: GlobalSettings,
    now: Date,
): string | null {
    if (channelNames(settings.notify).length === 0) return null
    const at = new Date(now)
    if (getMeta(db, 'digest_day') === localDay(now))
        at.setDate(at.getDate() + 1)
    at.setHours(settings.notify.digestHour, 0, 0, 0)
    const lastPush = getMeta(db, 'last_push_at')
    const beats =
        settings.notify.heartbeat
        && (!lastPush
            || at.getTime() - Date.parse(lastPush) >= HEARTBEAT_EVERY_MS)
    const unsent = Number(getMeta(db, 'no_channel_cursor') ?? 0)
    return beats || digestFromState(db, settings, undefined, unsent) ?
            at.toISOString()
        :   null
}

async function tiers(
    db: Db,
    ctx: Ctx,
    configDir: string,
): Promise<Map<string, Tier>> {
    const out = new Map<string, Tier>()
    for (const app of listApps(db)) {
        try {
            out.set(app.id, (await resolvePolicy(ctx, app, configDir)).tier)
        } catch {
            out.set(app.id, app.tier)
        }
    }
    return out
}

export async function flushOutbox(
    db: Db,
    ctx: Ctx,
    notify: NotifySettings,
    ownOf: (item: Pending) => Promise<Send[]> = async () => [],
): Promise<string[]> {
    const did: string[] = []
    const now = ctx.now()
    for (const item of pending(db)) {
        if (now.getTime() - Date.parse(item.createdAt) > GIVE_UP_AFTER_MS) {
            drop(db, item, now)
            did.push(`dropped "${item.message.title}"`)
            continue
        }
        const own = await ownOf(item)
        const result = await deliver(
            ctx,
            notify,
            item.message,
            item.channelsDone,
            own,
        )
        noteTrouble({ db }, own, result.errors)
        const outcome = recordAttempt(db, item, result, ctx.now())
        did.push(
            `${outcome === 'sent' ? 'sent' : 'failed to send'} "${item.message.title}"`,
        )
    }
    return did
}

export const notifyPhase: Phase = {
    name: 'notify',
    async run({ db, ctx, home, configDir, detectors }) {
        const settings = await loadGlobalSettings(ctx, configDir)
        const env = { db, ctx, home, configDir, detectors, version: '' }
        markBaselines(db, ctx.now())
        const shared = channelNames(settings.notify).length > 0
        // A channel added later starts from here, not from the whole past.
        if (!shared) setMeta(db, 'no_channel_cursor', String(lastEvent(env)))
        if (!shared && !listening(env, settings)) {
            // Whoever turns it on later is not told what is already on the screen.
            setMeta(db, 'immediate_cursor', String(lastEvent(env)))
            return { did: [] }
        }
        const now = ctx.now()
        const did: string[] = []
        const tierMap = await tiers(db, ctx, configDir)

        const fromPage = new Set<string>()
        for (const app of listApps(db))
            if (await watchedFromPage(ctx, app, configDir)) fromPage.add(app.id)
        const immediate = queueImmediate(db, {
            cursor: Number(getMeta(db, 'immediate_cursor') ?? 0),
            now,
            baseUrl: settings.baseUrl,
            tierOf: (appId) => tierMap.get(appId) ?? 'side',
            watchedFromPage: (appId) => fromPage.has(appId),
            baselineOf: (appId) => baselineOf(db, appId),
        })
        setMeta(db, 'immediate_cursor', String(immediate.lastEventId))
        if (immediate.queued > 0) {
            setMeta(db, 'last_push_at', now.toISOString())
            did.push(`queued ${immediate.queued} immediate`)
        }

        if (await queueMorning(env, settings))
            did.push('queued the morning summary')

        if (
            shared
            && now.getHours() >= settings.notify.digestHour
            && getMeta(db, 'digest_day') !== localDay(now)
        ) {
            const queued = queueDigest(
                db,
                settings,
                now,
                (appId) => tierMap.get(appId) ?? 'side',
            )
            if (queued !== 'nothing') did.push(`queued a ${queued}`)
        }

        did.push(
            ...(await flushOutbox(db, ctx, settings.notify, (item) =>
                reach(env, settings, item),
            )),
        )
        return { did }
    },
}
