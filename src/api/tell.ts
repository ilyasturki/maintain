import { timingSafeEqual } from 'node:crypto'
import { BRAND } from '../core/brand.ts'
import { UsageError } from '../core/errors.ts'
import { links, post } from '../notify/mail.ts'
import {
    addDevice,
    changePerson,
    forgetDevice,
    newToken,
    pushKey,
    readPerson,
} from '../notify/person.ts'
import { publicKey, pushable, encrypt } from '../notify/push.ts'
import { localTime } from '../notify/reach.ts'
import { MailError, isAddress } from '../notify/smtp.ts'
import { lastEvent } from '../notify/told.ts'
import { loadGlobalSettings } from '../daemon/global.ts'
import type { Body } from './actions.ts'
import { html } from './plain-page.ts'
import type { Telling } from './product.ts'
import type { QueryEnv } from './queries.ts'

const RESEND_MS = 60_000
const CONFIRM_MS = 2 * 24 * 3600_000

export async function tellingOf(env: QueryEnv): Promise<Telling> {
    const settings = await loadGlobalSettings(env.ctx, env.configDir)
    const { devices, mail, morning, trouble } = readPerson(env.db)
    const offered = settings.notify.mail !== null
    return {
        key: publicKey(pushKey(env.db)),
        devices: devices.map((device) => device.endpoint),
        mail: {
            offered,
            address: offered ? (mail?.address ?? null) : null,
            waiting: offered && mail !== null && !mail.confirmed,
        },
        summary: { on: morning.on, by: morning.by, hour: morning.hour },
        trouble,
    }
}

// The address the person's browser showed when it asked.
function originOf(request: Request): string {
    const given = URL.parse(request.headers.get('origin') ?? request.url)
    return given && /^https?:$/.test(given.protocol) ?
            given.origin
        :   new URL(request.url).origin
}

function keepClock(env: QueryEnv): void {
    const { clock } = env
    if (clock?.zone)
        changePerson(env.db, (person) => {
            person.clock = clock
        })
}

export async function keepDevice(
    env: QueryEnv,
    request: Request,
    body: Body,
): Promise<Telling> {
    if (typeof body.forget === 'string') {
        forgetDevice(env.db, body.forget)
        return tellingOf(env)
    }
    const { endpoint, keys } = (body.subscription ?? {}) as {
        endpoint?: unknown
        keys?: { p256dh?: unknown; auth?: unknown }
    }
    const unusable = new UsageError('This browser cannot be told')
    if (
        typeof endpoint !== 'string'
        || endpoint.length > 2000
        || typeof keys?.p256dh !== 'string'
        || typeof keys.auth !== 'string'
    )
        throw unusable
    const device = { endpoint, p256dh: keys.p256dh, auth: keys.auth }
    try {
        encrypt(new Uint8Array(), device)
    } catch {
        throw unusable
    }
    if (!(await pushable(env.ctx, endpoint))) throw unusable
    addDevice(env.db, { ...device, origin: originOf(request) })
    keepClock(env)
    return tellingOf(env)
}

export function setMorning(env: QueryEnv, body: Body): Promise<Telling> {
    const { on, by, hour } = body as {
        on?: unknown
        by?: unknown
        hour?: unknown
    }
    if (
        (on !== undefined && typeof on !== 'boolean')
        || (by !== undefined && by !== 'push' && by !== 'mail')
        || (hour !== undefined
            && !(
                Number.isInteger(hour)
                && Number(hour) >= 0
                && Number(hour) < 24
            ))
    )
        throw new UsageError('This request could not be read')
    keepClock(env)
    const now = env.ctx.now()
    changePerson(env.db, ({ morning, clock }) => {
        const here = localTime(now, clock.zone)
        const was = morning.on
        if (by !== undefined) morning.by = by
        if (hour !== undefined) morning.hour = hour as number
        if (on !== undefined) morning.on = on
        if (!morning.on) return
        if (!was) morning.cursor = lastEvent(env)
        // Turned on or moved to an hour already past: it starts tomorrow.
        if ((!was || hour !== undefined) && here.hour >= morning.hour)
            morning.day = here.day
    })
    return tellingOf(env)
}

export async function setAddress(
    env: QueryEnv,
    request: Request,
    body: Body,
): Promise<Telling> {
    if (body.address === null) {
        changePerson(env.db, (person) => {
            person.mail = null
            if (person.morning.by === 'mail') person.morning.on = false
        })
        return tellingOf(env)
    }
    const settings = await loadGlobalSettings(env.ctx, env.configDir)
    if (!settings.notify.mail)
        throw new UsageError('Mail is not set up on this computer')
    const address = typeof body.address === 'string' ? body.address.trim() : ''
    if (!isAddress(address)) throw new UsageError('This is not a mail address')
    const now = env.ctx.now()
    const before = readPerson(env.db).mail
    if (before && now.getTime() - Date.parse(before.at) < RESEND_MS)
        throw new UsageError('A mail was just sent. Wait a minute')
    const kept = {
        address,
        origin: originOf(request),
        token: newToken(),
        confirmed: false,
        at: now.toISOString(),
    }
    const { confirm, stop } = links(settings.baseUrl ?? kept.origin, kept)
    try {
        await post(env.ctx, settings.notify.mail, {
            to: address,
            subject: `Confirm your address for ${BRAND}`,
            heading: 'Should we write to you here?',
            blocks: [
                {
                    title: null,
                    lines: [
                        `${BRAND} will write when something needs you. If you did not ask for this, ignore this mail: nothing more will be sent.`,
                    ],
                },
            ],
            button: { label: 'Yes, write to me', href: confirm },
            stop,
            picture: null,
            at: now,
        })
    } catch (error) {
        if (error instanceof MailError) throw new UsageError(error.message)
        throw error
    }
    changePerson(env.db, (person) => {
        person.mail = kept
        person.trouble = null
    })
    keepClock(env)
    return tellingOf(env)
}

function isToken(given: string, kept: string): boolean {
    const x = Buffer.from(given)
    const y = Buffer.from(kept)
    return x.length === y.length && timingSafeEqual(x, y)
}

const said = (title: string, text: string, status = 200): Response =>
    html(
        `<h1>${title}</h1><p>${text}</p><p><a class="tap" href="/">Open ${BRAND}</a></p>`,
        status,
    )

const asking = (title: string, button: string): Response =>
    html(
        `<h1>${title}</h1><form method="post"><button class="btn main" type="submit">${button}</button></form>`,
    )

// Reached from a mail, without the password: the link's own key is what opens it.
export function mailPage(
    env: QueryEnv,
    request: Request,
    url: URL,
): Response | null {
    const what = url.pathname.slice('/mail/'.length)
    if (what !== 'confirm' && what !== 'stop') return null
    const posted = request.method === 'POST'
    if (!posted && request.method !== 'GET' && request.method !== 'HEAD')
        return new Response('Method not allowed', { status: 405 })
    const { mail } = readPerson(env.db)
    const known =
        mail !== null
        && isToken(url.searchParams.get('k') ?? '', mail.token)
        && (what === 'stop'
            || mail.confirmed
            || env.ctx.now().getTime() - Date.parse(mail.at) < CONFIRM_MS)
    if (!known)
        return what === 'stop' ?
                said('No mail is sent here.', 'There is nothing to stop.')
            :   said(
                    'This link no longer works.',
                    'Ask for a new one in the settings.',
                    404,
                )
    // A mail program that follows links must not press the button.
    if (!posted)
        return what === 'stop' ?
                asking('Stop these mails?', 'Stop them')
            :   asking('Write to you here?', 'Yes, write to me')
    if (env.ctx.dry)
        return said('This is a trial run.', 'Nothing was changed.', 403)
    changePerson(env.db, (person) => {
        if (what === 'confirm') person.mail!.confirmed = true
        else {
            person.mail = null
            if (person.morning.by === 'mail') person.morning.on = false
        }
    })
    return what === 'stop' ?
            said('Stopped.', 'No more mail will be sent.')
        :   said('Done.', 'You will get a mail when something needs you.')
}
