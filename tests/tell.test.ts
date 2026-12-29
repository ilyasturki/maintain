import { afterEach, beforeEach, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Telling } from '../src/api/product.ts'
import { startServer } from '../src/api/server.ts'
import { runCli } from '../src/cli/run.ts'
import { isPlain } from '../src/api/sentences.ts'
import { fakeCtx, realCtx } from '../src/core/ctx.ts'
import { dryCtx } from '../src/core/dry.ts'
import { type Db, openDb } from '../src/core/db.ts'
import { transition, upsertDetected } from '../src/core/finding.ts'
import type { Severity } from '../src/core/types.ts'
import type { TickEnv } from '../src/daemon/types.ts'
import { notifyPhase } from '../src/notify/phase.ts'
import { headerText } from '../src/notify/mail.ts'
import { parseServer, sendMail, stuffed } from '../src/notify/smtp.ts'
import { seedDb } from './seed.ts'
import { type MailServer, browser, mailServer, readMail } from './tell-kit.ts'

type Push = { path: string; headers: Headers; body: Buffer }

let dir: string
let db: Db
let mail: MailServer
let pushes: Push[]
let pushStatus: number
let pushService: Bun.Server<undefined>
let server: ReturnType<typeof startServer>
let ctx: ReturnType<typeof fakeCtx>
let site: 'up' | 'down'
let visited: string[]
let moves: (() => Response) | null
let dialled: Set<string>

const EVENING = new Date(2026, 2, 2, 22, 0)
const NIGHT = new Date(2026, 2, 3, 2, 0)

function configText(extra = ''): string {
    return `[notify.mail]\nfrom = "bot@example.org"\nserver = "smtp://bot%40example.org@127.0.0.1:${mail.port}"\npasswordFile = "/secret/mail"\n${extra}`
}

beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'maintain-tell-'))
    db = openDb(join(dir, 'maintain.db'))
    mail = await mailServer()
    pushes = []
    pushStatus = 201
    site = 'up'
    visited = []
    moves = null
    dialled = new Set()
    pushService = Bun.serve({
        port: 0,
        async fetch(request) {
            pushes.push({
                path: new URL(request.url).pathname,
                headers: request.headers,
                body: Buffer.from(await request.arrayBuffer()),
            })
            return new Response(null, { status: pushStatus })
        },
    })
    seedDb(db, {
        apps: [
            { id: 'shop', name: 'Kiln Lane', tier: 'prod', focus: 'maintain' },
        ],
    })
    const real = realCtx({ quiet: true })
    ctx = fakeCtx({
        now: EVENING,
        files: {
            [join(dir, 'config.toml')]: configText(),
            '/secret/mail': 'hunter2\n',
        },
        configDir: dir,
    })
    ctx.dial = real.dial
    ctx.secure = real.secure
    ctx.resolve = async (name) =>
        name === 'inside.example.net' ? ['10.0.0.4']
        : name === 'kiln.example.net' ? ['2606:2800:220:1::1', '93.184.216.34']
        : ['93.184.216.34']
    // Only the fakes are reached: what would leave the machine fails here.
    ctx.fetch = async (input, init) => {
        const asked = new URL(String(input))
        const headers = new Headers(init?.headers)
        const host = headers.get('host') ?? asked.host
        if (host === 'push.example.net')
            return fetch(
                `http://127.0.0.1:${pushService.port}${asked.pathname}`,
                { method: 'POST', headers, body: init?.body },
            )
        visited.push(`${host}${asked.pathname}`)
        if (host === 'www.cloudflare.com' || host === '192.168.1.1')
            return new Response('ok')
        if (host === 'kiln.example.net') dialled.add(asked.hostname)
        if (site === 'down') throw new Error('connection refused')
        if (moves && host === 'kiln.example.net') return moves()
        return new Response('<!doctype html><title>Kiln Lane</title>', {
            headers: { 'content-type': 'text/html' },
        })
    }
    server = startServer({
        env: { db, ctx, configDir: dir, version: '1', home: dir },
        port: 0,
        host: '127.0.0.1',
        uiDir: null,
    })
})

afterEach(async () => {
    await server.stop(true)
    await pushService.stop(true)
    mail.stop()
    db.close()
    rmSync(dir, { recursive: true, force: true })
})

const origin = () => `http://127.0.0.1:${server.port}`

async function post(path: string, body: unknown, clock = '') {
    const response = await fetch(`${origin()}/api/${path}`, {
        method: 'POST',
        headers: { 'x-maintain': '1', origin: origin(), 'x-clock': clock },
        body: JSON.stringify(body),
    })
    return {
        status: response.status,
        body: (await response.json()) as Telling & { error?: string },
    }
}

const telling = async () =>
    (await (await fetch(`${origin()}/api/push`)).json()) as Telling

const run = () =>
    notifyPhase.run({
        db,
        ctx,
        home: dir,
        configDir: dir,
        detectors: [],
        stop: () => false,
        load: () => ({ load1: 0, cpus: 4 }),
    } satisfies TickEnv)

async function phone(name = 'one') {
    const device = browser(`https://push.example.net/push/${name}`)
    const answer = await post('push', { subscription: device.subscription })
    expect(answer.status).toBe(200)
    return device
}

const linkIn = (text: string, what: 'confirm' | 'stop'): string =>
    new RegExp(`\\S+/mail/${what}\\?k=[\\w-]+`).exec(text)![0]

async function confirmed(address = 'ada@example.com') {
    expect((await post('mail', { address })).status).toBe(200)
    const link = linkIn(readMail(mail.mails.at(-1)!.data).text, 'confirm')
    await fetch(link, { method: 'POST' })
    mail.mails.length = 0
}

function ready(subject: string, at: Date, severity: Severity = 'medium') {
    const { id } = upsertDetected(
        db,
        'shop',
        'deps',
        'deps/osv',
        {
            kind: 'vuln',
            subject,
            severity,
            title: `Problem ${subject}`,
            detail: '',
            evidence: {},
            fix: 'agent',
        },
        at,
    )
    for (const to of ['queued', 'fixing', 'proposed'] as const)
        transition(db, id, to, { now: at, actor: 'daemon' })
    return id
}

test('one press: the phone is told what became ready in the night, once', async () => {
    const device = await phone()
    await run()
    const id = ready('pay', NIGHT)
    ctx.setNow(NIGHT)
    await run()
    await run()
    expect(pushes).toHaveLength(1)
    const [push] = pushes
    expect(push!.path).toBe('/push/one')
    expect(push!.headers.get('content-encoding')).toBe('aes128gcm')
    expect(push!.headers.get('ttl')).toBe('172800')
    expect(push!.headers.get('authorization')).toMatch(/^vapid t=.+, k=.+/)
    const said = device.read(push!.body)
    expect(said.title).toBe('maintain')
    expect(said.body).toStartWith('Kiln Lane: ')
    expect(said.body).toEndWith(' for your yes.')
    expect(said.path).toBe(`#/changes/${id}`)
    expect(mail.mails).toHaveLength(0)
})

test('a device that says it is gone is forgotten, one that refuses is said in a sentence', async () => {
    await phone()
    await run()
    pushStatus = 403
    ready('a', NIGHT)
    ctx.setNow(NIGHT)
    await run()
    const refused = (await telling()).trouble!
    expect(refused).toBe(
        'The notification service refused the notification (403).',
    )
    expect(isPlain(refused)).toBe(true)
    pushStatus = 410
    await run()
    expect((await telling()).devices).toEqual([])
    const sent = pushes.length
    await run()
    expect(pushes).toHaveLength(sent)
})

test('an address that is not a public https one is never sent to', async () => {
    for (const endpoint of [
        'http://push.example.net/x',
        'https://127.0.0.1/x',
        'https://192.168.1.4/x',
        'https://inside.example.net/x',
        'not an address',
    ]) {
        const answer = await post('push', {
            subscription: browser(endpoint).subscription,
        })
        expect(answer.status).toBe(400)
        expect(answer.body.error).toBe('This browser cannot be told')
    }
    expect((await telling()).devices).toEqual([])
})

test('mail: an address is written to only once it pressed the link, and can stop', async () => {
    expect((await post('mail', { address: 'ada@example.com' })).status).toBe(
        200,
    )
    const first = mail.mails[0]!
    expect(first.to).toBe('ada@example.com')
    expect(first.from).toBe('bot@example.org')
    expect(first.auth).toBe('\0bot@example.org\0hunter2')
    const link = linkIn(readMail(first.data).text, 'confirm')
    expect(link).toStartWith(origin())

    // Following the link alone presses nothing.
    expect((await fetch(link)).status).toBe(200)
    expect((await telling()).mail.waiting).toBe(true)
    await run()
    ready('a', NIGHT)
    ctx.setNow(NIGHT)
    await run()
    expect(mail.mails).toHaveLength(1)

    await fetch(link, { method: 'POST' })
    expect((await telling()).mail).toEqual({
        offered: true,
        address: 'ada@example.com',
        waiting: false,
    })
    const id = ready('b', NIGHT)
    await run()
    await run()
    expect(mail.mails).toHaveLength(2)
    const told = readMail(mail.mails[1]!.data)
    expect(told.subject).toStartWith('Kiln Lane: ')
    expect(told.text).toContain(`${origin()}/#/changes/${id}`)
    expect(told.html).toContain('Open and answer')

    const stop = linkIn(told.text, 'stop')
    expect(told.headers).toContain(`List-Unsubscribe: <${stop}>`)
    await fetch(stop)
    expect((await telling()).mail.address).toBe('ada@example.com')
    await fetch(stop, { method: 'POST' })
    expect((await telling()).mail.address).toBeNull()
    ready('c', NIGHT)
    await run()
    expect(mail.mails).toHaveLength(2)
})

test('mail: a link older than two days, or with another key, opens nothing', async () => {
    await post('mail', { address: 'ada@example.com' })
    const link = linkIn(readMail(mail.mails[0]!.data).text, 'confirm')
    const forged = await fetch(link.replace(/k=.*/, 'k=nope'), {
        method: 'POST',
    })
    expect(forged.status).toBe(404)
    ctx.advance(3 * 24 * 3600_000)
    expect((await fetch(link, { method: 'POST' })).status).toBe(404)
    expect((await telling()).mail.waiting).toBe(true)
})

test('mail: what comes from an app adds no header and no recipient', async () => {
    await confirmed()
    await run()
    db.query('UPDATE apps SET name = ?').run(
        'Café\r\nBcc: eve@example.com\r\n\r\n.\r\nMAIL FROM:<eve@example.com>',
    )
    ready('a', NIGHT)
    ctx.setNow(NIGHT)
    await run()
    expect(mail.mails).toHaveLength(1)
    const [got] = mail.mails
    expect(got!.to).toBe('ada@example.com')
    const { headers, subject } = readMail(got!.data)
    expect(headers).not.toMatch(/^Bcc:/im)
    expect(subject).toStartWith('Café Bcc: eve@example.com . MAIL FROM:')
    for (const line of got!.data.split('\r\n'))
        expect(line.length).toBeLessThan(999)
    for (const address of [
        'ada@example.com\r\nRCPT TO:<eve@example.com>',
        'ada@example.com, eve@example.com',
        'Ada <ada@example.com>',
        'ada',
    ]) {
        ctx.advance(61_000)
        const answer = await post('mail', { address })
        expect(answer.body.error).toBe('This is not a mail address')
    }
})

test('mail: refusals and a dead server are one sentence each, and it is tried again', async () => {
    const tries = async (): Promise<string> => {
        ctx.advance(61_000)
        const answer = await post('mail', { address: 'ada@example.com' })
        expect(answer.status).toBe(400)
        expect(isPlain(answer.body.error!)).toBe(true)
        return answer.body.error!
    }
    mail.mood.password = true
    expect(await tries()).toBe('The mail server refused the password.')
    mail.mood.password = false
    mail.mood.refuseRcpt = true
    expect(await tries()).toBe('The mail server refused this address.')
    mail.mood.refuseRcpt = false
    const port = mail.port
    mail.stop()
    expect(await tries()).toBe('The mail server did not answer.')
    expect((await telling()).mail.address).toBeNull()
    expect(port).toBeGreaterThan(0)
})

test('mail: a server that hangs is given up on', async () => {
    mail.mood.silent = true
    const server = parseServer(`smtp://127.0.0.1:${mail.port}`)!
    await expect(
        sendMail(
            ctx,
            server,
            null,
            { from: 'a@example.org', to: 'b@example.org' },
            'x',
            { replyMs: 200 },
        ),
    ).rejects.toThrow('The mail server took too long to answer.')
})

test('mail: away from this machine, no secure connection means nothing is sent', async () => {
    const there = ctx.dial!
    ctx.dial = (to) => there({ ...to, host: '127.0.0.1' })
    ctx.files[join(dir, 'config.toml')] = configText().replace(
        '@127.0.0.1:',
        '@mail.example.net:',
    )
    const answer = await post('mail', { address: 'ada@example.com' })
    expect(answer.body.error).toBe(
        'The mail server does not offer a secure connection, so nothing was sent.',
    )
    expect(mail.mails).toHaveLength(0)
})

test('the morning summary comes once, at its hour, only when something happened', async () => {
    await phone()
    await confirmed()
    await run()
    expect(
        (await post('summary', { on: true, by: 'mail', hour: 8 })).status,
    ).toBe(200)
    const work = await (await fetch(`${origin()}/api/idle`)).json()
    expect(work.nextWorkAt).toBe(new Date(2026, 2, 3, 8, 0).toISOString())

    ready('night', NIGHT)
    ctx.setNow(NIGHT)
    await run()
    mail.mails.length = 0
    pushes.length = 0
    ctx.setNow(new Date(2026, 2, 3, 7, 59))
    await run()
    expect(mail.mails).toHaveLength(0)
    // The machine slept past the hour: it is sent when it wakes.
    ctx.setNow(new Date(2026, 2, 3, 11, 30))
    await run()
    await run()
    expect(mail.mails).toHaveLength(1)
    expect(pushes).toHaveLength(0)
    const summary = readMail(mail.mails[0]!.data)
    expect(summary.subject).toBe('maintain this morning: 1 thing needs you')
    expect(summary.text).toContain('Needs you\n- Kiln Lane: ')
    expect(summary.text).toContain(`${origin()}/#/?open=away`)

    // More of it the same day brings no second summary, restarted or not.
    ready('noon', new Date(2026, 2, 3, 11, 40))
    ctx.setNow(new Date(2026, 2, 3, 11, 45))
    db.close()
    db = openDb(join(dir, 'maintain.db'))
    await run()
    const mornings = () =>
        mail.mails.filter((m) =>
            readMail(m.data).subject.startsWith('maintain this morning'),
        )
    expect(mornings()).toHaveLength(1)
    mail.mails.length = 1
    pushes.length = 0

    // What came after it waits for the next morning.
    ctx.setNow(new Date(2026, 2, 4, 8, 1))
    await run()
    expect(mornings()).toHaveLength(2)
    // Nothing new the next night: nothing is sent, though two still wait.
    ctx.setNow(new Date(2026, 2, 5, 8, 1))
    await run()
    expect(mornings()).toHaveLength(2)
})

test('the morning hour is the one where the person is', async () => {
    const device = await phone()
    await run()
    ctx.setNow(new Date('2026-03-02T12:00:00Z'))
    await post('summary', { on: true, by: 'push', hour: 8 }, '24 Asia/Tokyo')
    const work = await (await fetch(`${origin()}/api/idle`)).json()
    expect(work.nextWorkAt).toBe('2026-03-02T23:00:00.000Z')
    ready('night', new Date('2026-03-02T13:00:00Z'))
    await run()
    pushes.length = 0
    ctx.setNow(new Date('2026-03-02T22:59:00Z'))
    await run()
    expect(pushes).toHaveLength(0)
    ctx.setNow(new Date('2026-03-02T23:00:00Z'))
    await run()
    expect(pushes).toHaveLength(1)
    expect(device.read(pushes[0]!.body).body).toStartWith('1 thing needs you.')
})

test('the morning summary by notification, and none where it is off', async () => {
    const device = await phone()
    await run()
    await post('summary', { on: true, by: 'push', hour: 8 })
    ready('night', NIGHT)
    ctx.setNow(NIGHT)
    await run()
    pushes.length = 0
    ctx.setNow(new Date(2026, 2, 3, 8, 0))
    await run()
    await run()
    expect(pushes).toHaveLength(1)
    expect(device.read(pushes[0]!.body).body).toStartWith(
        '1 thing needs you. Kiln Lane: ',
    )
    await post('summary', { on: false })
    ready('later', new Date(2026, 2, 3, 9, 0))
    ctx.setNow(new Date(2026, 2, 4, 8, 0))
    await run()
    expect(pushes).toHaveLength(2)
    expect((await telling()).summary.on).toBe(false)
})

test('nothing kept to reach the person leaves in the export', async () => {
    await phone()
    await confirmed()
    const response = await fetch(`${origin()}/api/export`)
    const files = await new Bun.Archive(await response.bytes()).files()
    const at = [...files.keys()].find((name) => name.endsWith('maintain.db'))!
    const copy = join(dir, 'copy.db')
    await Bun.write(copy, files.get(at)!)
    const kept = openDb(copy)
    expect(
        kept
            .query("SELECT key FROM meta WHERE key IN ('person', 'push_key')")
            .all(),
    ).toEqual([])
    kept.close()
})

// Watched from the page unless a table is given, and looked at every six minutes.
async function watched(table = '') {
    db.query('UPDATE apps SET url = ?, tier = ?, focus = NULL').run(
        'https://kiln.example.net/shop',
        'side',
    )
    ctx.files[join(dir, 'config.toml')] = configText(
        `[prod]\nnetworkProbe = "https://192.168.1.1/"\n${table}`,
    )
    const device = await phone()
    const { scanPhase } = await import('../src/daemon/scan-phase.ts')
    const { DETECTORS } = await import('../src/detectors/index.ts')
    const tick = async (at: Date) => {
        ctx.setNow(at)
        const env = {
            db,
            ctx,
            home: dir,
            configDir: dir,
            detectors: DETECTORS,
            stop: () => false,
            load: () => ({ load1: 0, cpus: 4 }),
        }
        await scanPhase.run(env)
        await notifyPhase.run(env)
    }
    const at = (minutes: number) =>
        new Date(EVENING.getTime() + minutes * 60_000)
    return {
        device,
        async ticks(from: number, to: number) {
            for (let minute = from; minute <= to; minute += 6) {
                await tick(at(minute))
            }
        },
    }
}

test('an app added from the page is watched: down is told once, and back once', async () => {
    const { device, ticks } = await watched()
    await ticks(0, 0)
    expect(
        visited.filter((each) => each === 'kiln.example.net/shop'),
    ).toHaveLength(1)
    // Never by its name, which could answer something else a second time.
    expect([...dialled]).toEqual(['93.184.216.34'])
    site = 'down'
    await ticks(6, 60)
    expect(pushes).toHaveLength(1)
    expect(device.read(pushes[0]!.body).body).toStartWith(
        'Kiln Lane is down since ',
    )
    site = 'up'
    await ticks(66, 120)
    expect(pushes).toHaveLength(2)
    expect(device.read(pushes[1]!.body).body).toStartWith(
        'Kiln Lane is back, down ',
    )
})

const moved = (location: string) => () =>
    new Response(null, { status: 302, headers: { location } })

for (const target of [
    'https://auth.example.net/login',
    'https://auth.kiln.example.net/login',
    'https://inside.example.net/login',
    'http://192.168.1.9/login',
])
    test(`a page that redirects to ${target} answers, and only it is asked`, async () => {
        const { ticks } = await watched()
        moves = moved(target)
        await ticks(0, 60)
        expect([...new Set(visited)]).toEqual(['kiln.example.net/shop'])
        expect(pushes).toHaveLength(0)
        expect(
            db
                .query(
                    "SELECT title FROM findings WHERE detector LIKE 'prod/%'",
                )
                .all(),
        ).toEqual([])
    })

for (const [what, failing] of [
    ['a server error', () => new Response('no', { status: 503 })],
    ['a redirect loop', moved('https://kiln.example.net/shop')],
] as const)
    test(`${what} on a page-known address is told once, and back once`, async () => {
        const { device, ticks } = await watched()
        moves = failing
        await ticks(0, 60)
        moves = null
        await ticks(66, 120)
        expect(pushes.map((each) => device.read(each.body).body)).toEqual([
            expect.stringMatching(/^Kiln Lane is down since /),
            expect.stringMatching(/^Kiln Lane is back, down /),
        ])
        expect([...new Set(visited)].toSorted()).toEqual([
            '192.168.1.1/',
            'kiln.example.net/shop',
        ])
    })

test('an app with its own table is down when it redirects away, and fully checked', async () => {
    const { ticks } = await watched(
        '[prod.shop]\nurls = ["https://kiln.example.net"]\npaths = ["/shop"]\n',
    )
    moves = moved('https://auth.example.net/login')
    await ticks(0, 60)
    expect(db.query('SELECT title FROM findings').all()).toContainEqual({
        title: 'kiln.example.net/shop is down: it redirects to auth.example.net',
    })
    expect(visited).toContain('kiln.example.net/.env')
    expect(visited).toContain('rdap.org/domain/example.net')
})

test('a local or private address is never visited, and a table still wins', async () => {
    const { loadProdConfig } = await import('../src/core/prod-config.ts')
    const app = (url: string) => ({ id: 'shop', url }) as never
    const config = (url: string) => loadProdConfig(ctx, app(url), dir)
    for (const url of [
        'http://localhost:3000/',
        'http://192.168.1.9/',
        'https://inside.example.net/',
        // A plain address would read as down, and a code host is not the app.
        'http://kiln.example.net/',
        'https://github.com/me/shop',
    ])
        expect(await config(url)).toBeNull()
    expect((await config('https://kiln.example.net/a?b=1'))!.urls).toEqual([
        'https://kiln.example.net',
    ])
    ctx.files[join(dir, 'config.toml')] = configText(
        '[prod.shop]\nurls = ["https://other.example.net"]\n',
    )
    expect((await config('https://kiln.example.net/'))!.urls).toEqual([
        'https://other.example.net',
    ])
})

test('mail: nothing in a header ends a line, and no line of a mail can end it', () => {
    for (const text of ['x\r\nBcc: eve@example.com', 'é\nBcc: e@x.io'])
        expect(headerText(text)).not.toMatch(/[\r\n](?! )/)
    expect(headerText('=?UTF-8?B?eA==?=')).not.toBe('=?UTF-8?B?eA==?=')
    expect(stuffed('a\n.\n..b\nc')).toBe('a\r\n..\r\n...b\r\nc')
})

test('a retry repeats only what did not go through', async () => {
    await phone()
    await confirmed()
    await run()
    mail.mood.refuseRcpt = true
    ready('a', NIGHT)
    ctx.setNow(NIGHT)
    await run()
    expect(pushes).toHaveLength(1)
    expect((await telling()).trouble).toBe(
        'The mail server refused this address.',
    )
    mail.mood.refuseRcpt = false
    await run()
    await run()
    expect(pushes).toHaveLength(1)
    expect(mail.mails).toHaveLength(1)
    expect((await telling()).trouble).toBeNull()
})

test('a serious problem whose change is ready the same night is told once', async () => {
    await phone()
    await confirmed()
    await run()
    ready('pay', NIGHT, 'critical')
    ctx.setNow(NIGHT)
    await run()
    await run()
    expect(pushes).toHaveLength(1)
    expect(mail.mails).toHaveLength(1)
})

const idle = async () =>
    (await (await fetch(`${origin()}/api/idle`)).json()) as {
        idle: boolean
        nextWorkAt: string | null
    }

test('a summary nobody can receive keeps no computer awake', async () => {
    const device = await phone()
    await run()
    await post('summary', { on: true, hour: 8 })
    expect((await idle()).nextWorkAt).not.toBeNull()
    await post('push', { forget: device.subscription.endpoint })
    ctx.setNow(new Date(2026, 2, 3, 9, 0))
    expect(await idle()).toEqual({ idle: true, nextWorkAt: null })
})

test('a summary whose way is gone takes the other one', async () => {
    const device = await phone()
    await confirmed()
    await run()
    await post('summary', { on: true, by: 'push', hour: 8 })
    await post('push', { forget: device.subscription.endpoint })
    ready('a', NIGHT)
    ctx.setNow(new Date(2026, 2, 3, 8, 0))
    await run()
    expect(
        mail.mails.map((m) => readMail(m.data).subject).join('\n'),
    ).toContain('this morning')
})

test('the digest command also sends what still waits for the phone', async () => {
    await phone()
    await run()
    pushStatus = 500
    ready('a', NIGHT)
    ctx.setNow(NIGHT)
    await run()
    pushStatus = 201
    ctx.files[join(dir, 'maintain', 'config.toml')] = configText(
        '[notify.ntfy]\nurl = "https://ntfy.example.net"\ntopic = "t"\n',
    )
    const code = await runCli(['digest'], {
        env: { MAINTAIN_HOME: dir, XDG_CONFIG_HOME: dir },
        ctx,
        out: () => {},
        err: () => {},
        color: false,
        version: 'test',
        sourceDir: '/$bunfs/root',
    })
    expect(code).toBe(0)
    expect(pushes).toHaveLength(2)
})

test('a channel set up later does not start with the whole past', async () => {
    await phone()
    await run()
    const id = ready('old', NIGHT)
    transition(db, id, 'merged', { now: NIGHT, actor: 'daemon' })
    ctx.setNow(NIGHT)
    await run()
    // What was never sent anywhere is still there to be read.
    ctx.files[join(dir, 'maintain', 'config.toml')] = configText()
    let printed = ''
    await runCli(['digest', '--print'], {
        env: { MAINTAIN_HOME: dir, XDG_CONFIG_HOME: dir },
        ctx,
        out: (text) => (printed += text),
        err: () => {},
        color: false,
        version: 'test',
        sourceDir: '/$bunfs/root',
    })
    expect(printed).toContain('Done')
    ctx.files[join(dir, 'config.toml')] = configText(
        '[notify.webhook]\nurl = "https://hook.example.net/x"\n',
    )
    ctx.setNow(new Date(2026, 2, 20, 10, 0))
    await run()
    const sent = db
        .query<{ body: string }, []>('SELECT body FROM notifications')
        .all()
    expect(sent.map((s) => s.body).join('\n')).not.toContain('Done')
})

// Paris goes back from 03:00 to 02:00 on 25 October, and skips 02:00 on 29 March.
test('a change of clock brings one summary that day, never two or none', async () => {
    const device = await phone()
    await run()
    ctx.setNow(new Date('2026-03-27T12:00:00Z'))
    await post('summary', { on: true, by: 'push', hour: 2 }, '24 Europe/Paris')
    const mornings = async (...times: string[]) => {
        pushes.length = 0
        for (const [index, time] of times.entries()) {
            ready(`at-${time}`, new Date(Date.parse(time) - 60_000))
            ctx.setNow(new Date(time))
            await run()
            if (index === 0) await run()
        }
        return pushes.filter((each) =>
            /needs? you\./.test(device.read(each.body).body),
        ).length
    }
    // There is no 02:00 on the spring night.
    expect(await mornings('2026-03-29T01:05:00Z')).toBe(1)
    // 02:30 is met twice on the autumn night.
    expect(await mornings('2026-10-25T00:30:00Z', '2026-10-25T01:30:00Z')).toBe(
        1,
    )
})

test('a dry run sends nothing, to a phone or by mail', async () => {
    await phone()
    await confirmed()
    await run()
    mail.mails.length = 0
    ready('a', NIGHT)
    ctx.setNow(NIGHT)
    ctx = dryCtx(ctx) as typeof ctx
    await run()
    expect(pushes).toHaveLength(0)
    expect(mail.mails).toHaveLength(0)
})

test('what could not go through for two days is given up', async () => {
    await phone()
    await run()
    pushStatus = 500
    ready('a', NIGHT)
    ctx.setNow(NIGHT)
    await run()
    ctx.setNow(new Date(NIGHT.getTime() + 49 * 60 * 60_000))
    pushStatus = 201
    pushes.length = 0
    await run()
    await run()
    expect(pushes).toHaveLength(0)
})
