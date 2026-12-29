import { readFileSync } from 'node:fs'
import { extname, join } from 'node:path'
import type { QueryEnv } from '../api/queries.ts'
import { BRAND } from '../core/brand.ts'
import { isLocalHost } from '../core/prod-config.ts'
import type { GlobalSettings } from '../core/settings.ts'
import type { Send } from './channels.ts'
import { type Picture, links, post } from './mail.ts'
import {
    type Address,
    type Device,
    type Morning,
    changePerson,
    channelOf,
    forgetDevice,
    pushKey,
    readPerson,
} from './person.ts'
import { sendPush } from './push.ts'
import { lastEvent, toldAtOnce, toldThisMorning } from './told.ts'
import { enqueue, type Pending } from './outbox.ts'
import type { Message, Told } from './types.ts'

const PICTURES: Record<string, string> = {
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.webp': 'image/webp',
}

const cut = (text: string, most: number): string =>
    text.length <= most ? text : `${text.slice(0, most - 1)}…`

// A push service wants a way to reach whoever sends: never a person's address.
function contact(device: Device, settings: GlobalSettings): string {
    for (const at of [device.origin, settings.baseUrl]) {
        const url = URL.parse(at ?? '')
        if (url?.protocol === 'https:' && !isLocalHost(url.hostname))
            return url.origin
    }
    return `mailto:${BRAND}@example.org`
}

function pictureOf(home: string, name: string | null): Picture | null {
    const type = name && PICTURES[extname(name).toLowerCase()]
    if (!name || !type) return null
    try {
        return { type, bytes: readFileSync(join(home, 'pictures', name)) }
    } catch {
        return null
    }
}

export async function mailTold(
    env: QueryEnv,
    settings: GlobalSettings,
    address: Address,
    told: Told,
): Promise<void> {
    const base = settings.baseUrl ?? address.origin
    await post(env.ctx, settings.notify.mail!, {
        to: address.address,
        subject: told.subject,
        heading: told.heading,
        blocks: told.blocks,
        button: { label: told.button, href: `${base}/${told.path}` },
        stop: links(base, address).stop,
        picture: pictureOf(env.home, told.picture),
        at: env.ctx.now(),
    })
}

export const listening = (env: QueryEnv, settings: GlobalSettings): boolean => {
    const { devices, mail } = readPerson(env.db)
    return (
        devices.length > 0 || Boolean(settings.notify.mail && mail?.confirmed)
    )
}

async function wording(env: QueryEnv, item: Pending): Promise<Told> {
    const { message, findingId, reason } = item
    if (message.told) return message.told
    const found =
        findingId && reason ?
            await toldAtOnce(env, message, findingId, reason)
        :   null
    return (
        found ?? {
            subject: message.title,
            heading: message.title,
            blocks: [{ title: null, lines: [message.body] }],
            button: 'Open',
            path: '#/',
            picture: null,
        }
    )
}

// A problem found and already waiting for an answer is one thing to hear.
const overtaken = (db: QueryEnv['db'], item: Pending): boolean =>
    item.reason === 'critical'
    && (item.message.members ?? 1) === 1
    && db
        .query(
            `SELECT 1 FROM notifications WHERE finding_id = ? AND created_at >= ?
             AND reason IN ('ready', 'needs_you')`,
        )
        .get(item.findingId, item.createdAt) !== null

export async function reach(
    env: QueryEnv,
    settings: GlobalSettings,
    item: Pending,
): Promise<Send[]> {
    const { message } = item
    if (message.kind !== 'immediate' && !message.only) return []
    if (overtaken(env.db, item)) return []
    const person = readPerson(env.db)
    const devices = message.only === 'mail' ? [] : person.devices
    const mail =
        (
            message.only !== 'push'
            && settings.notify.mail
            && person.mail?.confirmed
        ) ?
            person.mail
        :   null
    if (devices.length === 0 && !mail) return []
    const told = await wording(env, item)
    const spoken =
        told.push
        ?? `${/[.!?]$/.test(told.subject) ? told.subject : `${told.subject}.`} ${told.heading}`
    const sends: Send[] = devices.map((device) => ({
        name: channelOf(device),
        async send() {
            const outcome = await sendPush(
                env.ctx,
                pushKey(env.db),
                device,
                contact(device, settings),
                {
                    title: BRAND,
                    body: cut(spoken, 600),
                    path: told.path,
                    tag: cut(told.path, 200),
                },
            )
            if (outcome === 'gone') forgetDevice(env.db, device.endpoint)
        },
    }))
    if (mail)
        sends.push({
            name: 'mail',
            send: () => mailTold(env, settings, mail, told),
        })
    return sends
}

export function noteTrouble(
    env: Pick<QueryEnv, 'db'>,
    sends: Send[],
    errors: Record<string, string>,
): void {
    if (sends.length === 0) return
    const said = sends.map((s) => errors[s.name]).find(Boolean) ?? null
    changePerson(env.db, (person) => {
        person.trouble = said
    })
}

const QUARTER_MS = 15 * 60_000

// The date and the hour where the person is, not where this computer is.
export function localTime(
    now: Date,
    zone?: string,
): { day: string; hour: number } {
    const [date = '', hour] = new Intl.DateTimeFormat('en-CA', {
        timeZone: zone,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        hourCycle: 'h23',
    })
        .format(now)
        .split(', ')
    return { day: date, hour: Number(hour) }
}

function isDue(morning: Morning, at: Date, zone?: string): boolean {
    const { day, hour } = localTime(at, zone)
    return hour >= morning.hour && (morning.day === null || day > morning.day)
}

// When the next morning summary is due, for a host that sleeps in between.
export function nextMorning(env: Pick<QueryEnv, 'db' | 'ctx'>): string | null {
    const { morning, clock } = readPerson(env.db)
    if (!morning.on) return null
    let at = env.ctx.now().getTime()
    while (!isDue(morning, new Date(at), clock.zone))
        at = (Math.floor(at / QUARTER_MS) + 1) * QUARTER_MS
    return new Date(at).toISOString()
}

// The day's turn is taken whether or not something is sent, so there is never a second one.
export async function queueMorning(
    env: QueryEnv,
    settings: GlobalSettings,
): Promise<boolean> {
    const now = env.ctx.now()
    const { morning, clock } = readPerson(env.db)
    const { day } = localTime(now, clock.zone)
    if (!morning.on || !isDue(morning, now, clock.zone)) return false
    // What happens while the words are being built is for tomorrow.
    const cursor = lastEvent(env)
    const told = await toldThisMorning(env, morning.cursor, cursor)
    return env.db.transaction(() => {
        const { morning: current, devices, mail } = readPerson(env.db)
        if (!current.on || current.day === day) return false
        changePerson(env.db, (person) => {
            person.morning.day = day
            person.morning.cursor = cursor
        })
        if (!told || !listening(env, settings)) return false
        // The way that was chosen may be gone since: it then takes the other.
        const mailed = Boolean(settings.notify.mail && mail?.confirmed)
        const by =
            current.by === 'push' ?
                devices.length > 0 ?
                    'push'
                :   'mail'
            : mailed ? 'mail'
            : 'push'
        const message: Message = {
            kind: 'digest',
            title: told.subject,
            body: told.blocks
                .map((b) => [b.title, ...b.lines].filter(Boolean).join('\n'))
                .join('\n\n'),
            link: settings.baseUrl ? `${settings.baseUrl}/${told.path}` : null,
            priority: 'default',
            sections: {},
            only: by,
            told,
        }
        enqueue(env.db, message, now)
        return true
    })()
}
