import { afterEach, expect, test } from 'bun:test'
import {
    existsSync,
    mkdirSync,
    readFileSync,
    readdirSync,
    rmSync,
    statSync,
    writeFileSync,
} from 'node:fs'
import { spawn } from 'node:child_process'
import { dirname, join } from 'node:path'
import type { Ai, EngineChoice, SignIn, WaysIn } from '../src/api/product.ts'
import type { QueryEnv } from '../src/api/queries.ts'
import { startServer } from '../src/api/server.ts'
import { claudeSecrets, codexSecrets } from '../src/agent/credentials.ts'
import { realCtx } from '../src/core/ctx.ts'
import { openDb } from '../src/core/db.ts'
import { dryCtx } from '../src/core/dry.ts'
import { scrub } from '../src/core/scrub.ts'
import { loadGlobalSettings } from '../src/daemon/global.ts'
import { makeHome } from './kit.ts'
import {
    CHATGPT_CODE,
    CHATGPT_LINK,
    CLAUDE_LINK,
    type LoginMode,
    layOut,
    stubAi,
} from './world.ts'

const cleanups: (() => unknown)[] = []
afterEach(async () => {
    for (const clean of cleanups.splice(0).toReversed()) await clean()
})

const POSTED = { authorization: 'Bearer TEST-password', 'x-maintain': '1' }
const CODE = 'TESTcode123#TESTstate456'
const CLAUDE_KEY = 'sk-ant-api03-TESTTESTTEST'
const CHATGPT_KEY = 'sk-proj-TESTTESTTEST'

const SET = [
    'MAINTAIN_CLAUDE_BIN',
    'MAINTAIN_CODEX_BIN',
    'CODEX_HOME',
    'HOME',
    'TEST_UNRELATED',
] as const

type Options = {
    config?: string
    hosted?: boolean
    dry?: boolean
    mode?: LoginMode
    patience?: QueryEnv['patience']
    answers?: (request: Request) => Response | Promise<Response>
}

function open(options: Options = {}) {
    const home = makeHome()
    const at = (name: string) => join(home.path, name)
    const configDir = at('settings')
    mkdirSync(configDir)
    mkdirSync(at('data'))
    writeFileSync(join(configDir, 'config.toml'), options.config ?? '')
    const ai = stubAi(home)
    ai.set('out')
    ai.set('out', 'codex')
    ai.login(options.mode ?? 'in')
    const before = { ...process.env }
    for (const name of [
        'MAINTAIN_CLAUDE_BIN',
        'MAINTAIN_CODEX_BIN',
        'CODEX_HOME',
    ])
        process.env[name] = home.env[name]
    process.env.HOME = home.path
    process.env.TEST_UNRELATED = 'TEST-never-given'
    const db = openDb(at('data/maintain.db'))
    const said: string[] = []
    const asked: Request[] = []
    const real = {
        ...realCtx({ quiet: true }),
        log: (_level: string, line: string) => void said.push(line),
        fetch: async (input: string | URL, init?: RequestInit) => {
            const request = new Request(input, init)
            asked.push(request)
            return (options.answers ?? (() => Response.json({ data: [] })))(
                request,
            )
        },
    }
    const env: QueryEnv = {
        db,
        ctx: options.dry ? dryCtx(real) : real,
        configDir,
        version: '1',
        home: at('data'),
        hosted: options.hosted ?? false,
        patience: options.patience,
    }
    let link = ''
    const server = startServer({
        env,
        port: 0,
        host: '127.0.0.1',
        uiDir: null,
        token: 'TEST-password',
        onLink: (path) => {
            link = path
        },
    })
    cleanups.push(
        () => home.cleanup(),
        () => {
            for (const name of SET)
                if (before[name] === undefined) delete process.env[name]
                else process.env[name] = before[name]
        },
        () => db.close(),
        () => server.stop(true),
        () => post('start', { way: 'chatgpt' }).then(stopOf),
    )
    const url = (path: string) => `http://127.0.0.1:${server.port}/api/${path}`
    const post = async (path: string, body: object = {}, headers = {}) =>
        fetch(url(`ways-in/${path}`), {
            method: 'POST',
            headers: { ...POSTED, ...headers },
            body: JSON.stringify(body),
        })
    const stopOf = async (response: Response) => {
        if (response.ok)
            await post(`${((await response.json()) as SignIn).attempt}/stop`)
    }
    const read = async <T>(path: string): Promise<T> =>
        (await (await fetch(url(path), { headers: POSTED })).json()) as T
    // What a message meets: 200 or 409, once the AI has been asked.
    const say = async () => {
        db.run(
            `INSERT OR IGNORE INTO apps (id, name, path, default_branch, added_at) VALUES ('a', 'a', '${home.path}', 'main', '2026-01-01T00:00:00.000Z')`,
        )
        return fetch(url('projects/a/say'), {
            method: 'POST',
            headers: POSTED,
            body: JSON.stringify({ text: 'TEST add a map' }),
        })
    }
    const start = async (way: 'claude' | 'chatgpt') =>
        (await (await post('start', { way })).json()) as SignIn
    // As a browser holds it, once its owner opened the link.
    const cookie = async () => {
        const opened = await fetch(new URL(link, url('')), {
            redirect: 'manual',
        })
        return (opened.headers.get('set-cookie') ?? '').split(';')[0] as string
    }
    const pid = () => Number(readFileSync(at('login.pid'), 'utf8'))
    return {
        at,
        ai,
        configDir,
        said,
        asked,
        url,
        post,
        read,
        say,
        start,
        cookie,
        pid,
        codeGiven: () =>
            existsSync(at('login.code')) ?
                readFileSync(at('login.code'), 'utf8')
            :   '',
    }
}

// One that ended stays listed until whoever took it over reads how.
const isAlive = (pid: number): boolean => {
    try {
        const stat = readFileSync(`/proc/${pid}/stat`, 'utf8')
        return !/\) [ZX] /.test(stat)
    } catch {
        return false
    }
}

async function until(check: () => boolean | Promise<boolean>): Promise<void> {
    while (!(await check())) await Bun.sleep(25)
}

const errorOf = async (response: Response) =>
    ((await response.json()) as { error: string }).error

const ended = (page: ReturnType<typeof open>, attempt: string) =>
    until(async () =>
        /done|failed/.test(
            (await page.read<SignIn>(`ways-in/${attempt}`)).step,
        ),
    )

test('Claude is signed in from the page: its own link, then the code handed back to it', async () => {
    const page = open()
    const told = await page.start('claude')
    expect(told).toMatchObject({
        step: 'waiting',
        link: CLAUDE_LINK,
        code: null,
    })
    const given = readFileSync(page.at('login.env'), 'utf8')
    expect(given).toContain(`HOME=${page.at('')}`.replace(/\/$/, ''))
    expect(given).not.toContain('TEST-never-given')

    const response = await page.post(`${told.attempt}/code`, {
        code: `  ${CODE}\n`,
    })
    expect(((await response.json()) as SignIn).step).toBe('checking')
    await ended(page, told.attempt)
    expect((await page.read<SignIn>(`ways-in/${told.attempt}`)).step).toBe(
        'done',
    )
    expect(page.codeGiven()).toBe(`${CODE}\n`)
    const [claude] = await page.read<EngineChoice[]>('ai')
    expect(claude).toMatchObject({ connected: true, chosen: true })
})

test('ChatGPT is signed in from the page: its link and its code, then a yes over there', async () => {
    const page = open()
    const told = await page.start('chatgpt')
    expect(told).toMatchObject({ link: CHATGPT_LINK, code: CHATGPT_CODE })
    expect(
        (await page.post(`${told.attempt}/code`, { code: CODE })).status,
    ).toBe(409)
    page.ai.allow()
    await ended(page, told.attempt)
    const last = await page.read<SignIn>(`ways-in/${told.attempt}`)
    expect(last).toMatchObject({ step: 'done', code: null })
    const ais = await page.read<EngineChoice[]>('ai')
    expect(ais.find((one) => one.chosen)).toMatchObject({
        engine: 'codex',
        connected: true,
    })
})

test('a refused sign-in says so, and another one can start', async () => {
    const page = open({ mode: 'refuse' })
    const first = await page.start('claude')
    await page.post(`${first.attempt}/code`, { code: CODE })
    await ended(page, first.attempt)
    expect(await page.read<SignIn>(`ways-in/${first.attempt}`)).toMatchObject({
        step: 'failed',
        sentence:
            'Claude did not accept this sign-in. Start again for a new one',
    })
    page.ai.allow()
    const second = await page.start('chatgpt')
    await ended(page, second.attempt)
    expect((await page.read<SignIn>(`ways-in/${second.attempt}`)).step).toBe(
        'failed',
    )
    page.ai.login('in')
    expect((await page.start('claude')).step).toBe('waiting')
})

test('half a code is refused before it reaches the program, and the sign-in goes on', async () => {
    const page = open()
    const { attempt } = await page.start('claude')
    for (const code of [
        '',
        'TESTcode123',
        `${CODE}\nmore#x`,
        '$(id)#`id`',
        7,
    ]) {
        const response = await page.post(`${attempt}/code`, { code })
        expect(response.status).toBe(400)
        expect(await errorOf(response)).toContain('not the whole code')
    }
    expect(page.codeGiven()).toBe('')
    expect((await page.read<SignIn>(`ways-in/${attempt}`)).step).toBe('waiting')
})

test('a code goes only to the sign-in that asked for it', async () => {
    const page = open()
    const first = await page.start('claude')
    const firstPid = page.pid()
    const second = await page.start('claude')
    expect(second.attempt).not.toBe(first.attempt)
    await until(() => !isAlive(firstPid))
    expect(isAlive(page.pid())).toBe(true)
    for (const attempt of [first.attempt, 'TEST', '%2e%2e'])
        expect(
            (await page.post(`${attempt}/code`, { code: CODE })).status,
        ).toBe(404)
    expect(page.codeGiven()).toBe('')
    // The one replaced cannot stop the one that replaced it.
    await page.post(`${first.attempt}/stop`)
    expect(isAlive(page.pid())).toBe(true)
})

test('the program ends when the page is left', async () => {
    const page = open()
    const { attempt } = await page.start('claude')
    const pid = page.pid()
    expect(isAlive(pid)).toBe(true)
    await page.post(`${attempt}/stop`)
    await until(() => !isAlive(pid))
    expect((await page.post(`${attempt}/code`, { code: CODE })).status).toBe(
        404,
    )
})

test.each([
    ['nobody looks at it any more', { silent: 300 }],
    ['it lasts too long', { whole: 300 }],
])('the program ends when %s', async (_name, patience) => {
    const page = open({ patience })
    const { attempt } = await page.start('chatgpt')
    const pid = page.pid()
    await until(() => !isAlive(pid))
    expect((await page.read<SignIn>(`ways-in/${attempt}`)).step).toBe('failed')
})

test('a page that keeps looking keeps its sign-in', async () => {
    const page = open({ patience: { silent: 600 } })
    const { attempt } = await page.start('chatgpt')
    const pid = page.pid()
    const from = Date.now()
    await until(async () => {
        await page.read(`ways-in/${attempt}`)
        return Date.now() - from > 1500
    })
    expect(isAlive(pid)).toBe(true)
})

test('a program that never answers is ended, before its link and after the code', async () => {
    const page = open({
        mode: 'silent',
        patience: { link: 300, checking: 300 },
    })
    const response = await page.post('start', { way: 'claude' })
    expect(response.status).toBe(409)
    expect(await errorOf(response)).toContain('Claude did not answer')
    await until(() => !isAlive(page.pid()))

    page.ai.login('mute')
    const { attempt } = await page.start('claude')
    await page.post(`${attempt}/code`, { code: CODE })
    await ended(page, attempt)
    await until(() => !isAlive(page.pid()))
})

test('a link to another site is never handed to the page', async () => {
    const page = open({ mode: 'elsewhere' })
    for (const way of ['claude', 'chatgpt'] as const) {
        const response = await page.post('start', { way })
        expect(response.status).toBe(409)
        const text = await response.text()
        expect(text).toContain('not one of')
        expect(text).not.toContain('example.org')
        await until(() => !isAlive(page.pid()))
    }
})

test('an AI that is not installed gives its command here, and none when hosted', async () => {
    for (const hosted of [false, true]) {
        const page = open({ hosted })
        page.ai.set('absent')
        const [claude] = await page.read<EngineChoice[]>('ai')
        expect(claude?.installed).toBe(false)
        expect(claude?.problem?.sentence).toContain('not installed')
        expect(claude?.problem?.command === null).toBe(hosted)
    }
})

test('hosted, only a key is offered until the host allows the others', async () => {
    const hosted = open({ hosted: true })
    expect(
        (await hosted.read<WaysIn>('ways-in')).ways.map(({ way }) => way),
    ).toEqual(['key'])
    for (const way of ['claude', 'chatgpt'])
        expect((await hosted.post('start', { way })).status).toBe(409)
    expect(existsSync(hosted.at('login.pid'))).toBe(false)

    const allowed = open({
        hosted: true,
        config: '[ai]\nwaysIn = ["claude", "key"]\n',
    })
    expect((await allowed.start('claude')).link).toBe(CLAUDE_LINK)
    expect((await allowed.post('start', { way: 'chatgpt' })).status).toBe(409)

    const noKey = open({ config: '[ai]\nwaysIn = ["claude"]\n' })
    expect((await noKey.post('key', { key: CLAUDE_KEY })).status).toBe(409)
    expect(noKey.asked).toEqual([])
})

test('on one’s own computer, every way is offered, with what is installed', async () => {
    const page = open()
    page.ai.set('absent', 'codex')
    expect((await page.read<WaysIn>('ways-in')).ways).toEqual([
        { way: 'claude', connected: false, installed: true },
        { way: 'chatgpt', connected: false, installed: false },
        { way: 'key', connected: false, installed: true },
    ])
})

test.each([
    ['claude', CLAUDE_KEY, 'https://api.anthropic.com/v1/models'],
    ['codex', CHATGPT_KEY, 'https://api.openai.com/v1/models'],
])(
    'a key for %s is checked once, kept for its owner alone, and never shown again',
    async (engine, key, asks) => {
        const page = open({ hosted: true })
        const response = await page.post('key', { key: ` ${key} ` })
        const answer = await response.text()
        expect(JSON.parse(answer) as Ai).toMatchObject({
            engine,
            connected: true,
            billing: 'key',
            dailyUsd: 5,
        })
        expect(page.asked.map(({ url }) => url)).toEqual([asks])
        const file = join(page.configDir, 'keys', engine)
        expect(readFileSync(file, 'utf8')).toBe(key)
        expect(statSync(file).mode & 0o777).toBe(0o600)
        expect(statSync(join(file, '..')).mode & 0o777).toBe(0o700)

        const seen = [
            answer,
            ...(await Promise.all(
                ['ai', 'ways-in', 'home', 'setup'].map(async (path) =>
                    JSON.stringify(await page.read(path)),
                ),
            )),
            ...page.said,
        ].join('\n')
        expect(seen).not.toContain(key)
        const packed = await fetch(page.url('export'), { headers: POSTED })
        const files = await new Bun.Archive(await packed.bytes()).files()
        expect([...files.keys()].join('\n')).not.toContain('keys')
        for (const [, one] of files) expect(await one.text()).not.toContain(key)
    },
)

test('a key that is refused, unknown or could not be checked is not kept', async () => {
    let status = 401
    const page = open({
        answers: () => {
            if (status === 0) throw new Error('no network')
            return new Response(null, { status })
        },
    })
    const kept = () => existsSync(join(page.configDir, 'keys'))
    const refused = await page.post('key', { key: CLAUDE_KEY })
    expect(refused.status).toBe(400)
    expect(await errorOf(refused)).toContain('Anthropic refused this key')
    for (status of [500, 0])
        expect((await page.post('key', { key: CHATGPT_KEY })).status).toBe(409)
    expect(kept()).toBe(false)
    const { length } = page.asked
    // The third one is a sign-in, which a host may not take.
    for (const key of [
        '',
        'TEST words',
        'sk-ant-oat01-TESTTESTTEST',
        'sk-a b',
        7,
    ])
        expect((await page.post('key', { key })).status).toBe(400)
    expect(page.asked.length).toBe(length)
    expect(kept()).toBe(false)
    expect(scrub('hello TEST words')).toBe('hello TEST words')
})

test('signing in after a key stops the key from paying', async () => {
    const page = open()
    await page.post('key', { key: CLAUDE_KEY })
    const { attempt } = await page.start('claude')
    await page.post(`${attempt}/code`, { code: CODE })
    await ended(page, attempt)
    expect(readFileSync(join(page.configDir, 'keys/claude'), 'utf8')).toBe('')
    expect((await page.read<EngineChoice[]>('ai'))[0]).toMatchObject({
        connected: true,
        billing: 'plan',
    })
})

test('signing in stops a key named in the settings from paying too', async () => {
    const page = open()
    const file = page.at('TEST-key')
    writeFileSync(file, CLAUDE_KEY, { mode: 0o600 })
    writeFileSync(
        join(page.configDir, 'config.toml'),
        `[ai.claude]\napiKeyFile = "${file}"\n`,
    )
    const claude = async () => (await page.read<EngineChoice[]>('ai'))[0]
    expect(await claude()).toMatchObject({ billing: 'key' })
    const { attempt } = await page.start('claude')
    await page.post(`${attempt}/code`, { code: CODE })
    await ended(page, attempt)
    expect(await claude()).toMatchObject({ connected: true, billing: 'plan' })
})

test('a sign-in that fails leaves the key that was paying', async () => {
    const page = open({ mode: 'unsure' })
    await page.post('key', { key: CLAUDE_KEY })
    const { attempt } = await page.start('claude')
    await page.post(`${attempt}/code`, { code: CODE })
    await ended(page, attempt)
    expect((await page.read<SignIn>(`ways-in/${attempt}`)).step).toBe('failed')
    expect((await page.read<EngineChoice[]>('ai'))[0]).toMatchObject({
        connected: true,
        billing: 'key',
    })
})

test('a key given while a sign-in is being checked is the one that stays', async () => {
    const page = open()
    const { attempt } = await page.start('claude')
    writeFileSync(page.at('status.held'), '')
    await page.post(`${attempt}/code`, { code: CODE })
    await until(() => existsSync(page.at('status.asked')))
    expect((await page.post('key', { key: CHATGPT_KEY })).status).toBe(200)
    rmSync(page.at('status.held'))
    const chosen = async () =>
        (await page.read<EngineChoice[]>('ai')).find((one) => one.chosen)
    for (let look = 0; look < 3; look++)
        expect(await chosen()).toMatchObject({
            engine: 'codex',
            billing: 'key',
        })
    expect(existsSync(join(page.configDir, 'keys/claude'))).toBe(false)
})

test('a sign-in that worked is not lost while its account is read slowly', async () => {
    const page = open({ patience: { checking: 500 } })
    const { attempt } = await page.start('claude')
    writeFileSync(page.at('status.slow'), '')
    await page.post(`${attempt}/code`, { code: CODE })
    await ended(page, attempt)
    expect((await page.read<SignIn>(`ways-in/${attempt}`)).step).toBe('done')
})

test.each([
    ['claude', CLAUDE_KEY, 'Anthropic'],
    ['codex', CHATGPT_KEY, 'OpenAI'],
] as const)(
    'a key of %s that stops working is asked for once, until one works',
    async (engine, key, maker) => {
        for (const why of ['refused', 'no credit'] as const) {
            const page = open({ hosted: true })
            const ai = async () => (await page.read<{ ai: Ai }>('home')).ai
            await page.post('key', { key })
            page.ai.refuse('unreachable', engine)
            expect((await page.say()).status).toBe(409)
            expect(await ai()).toMatchObject({ connected: true, problem: null })

            page.ai.refuse(why, engine)
            expect(await errorOf(await page.say())).toContain('signed out')
            const refused = await ai()
            expect(refused).toMatchObject({ engine, connected: false })
            expect(refused.problem?.sentence).toStartWith(
                `${maker} no longer takes this key`,
            )
            expect(refused.problem?.command).toBeNull()
            expect((await page.read<WaysIn>('ways-in')).ways).toMatchObject([
                { way: 'key', connected: false },
            ])

            page.ai.refuse(null, engine)
            const other = await page.post('key', { key: `${key}2` })
            expect(await other.json()).toMatchObject({
                engine,
                connected: true,
                problem: null,
            })
        }
    },
)

test('a key given again once it has credit is taken', async () => {
    const page = open({ hosted: true })
    await page.post('key', { key: CLAUDE_KEY })
    page.ai.refuse('no credit')
    await page.say()
    expect((await page.read<{ ai: Ai }>('home')).ai.connected).toBe(false)
    page.ai.refuse(null)
    const again = await page.post('key', { key: CLAUDE_KEY })
    expect(await again.json()).toMatchObject({ connected: true })
})

test.each([
    ['claude', 'claude'],
    ['chatgpt', 'codex'],
] as const)(
    'a sign-in to %s that is refused is asked for once, and a new one that fails changes nothing',
    async (way, engine) => {
        const page = open()
        const ai = async () => (await page.read<{ ai: Ai }>('home')).ai
        const signIn = async () => {
            const { attempt } = await page.start(way)
            if (way === 'claude')
                await page.post(`${attempt}/code`, { code: CODE })
            else page.ai.allow()
            await ended(page, attempt)
        }
        await signIn()
        expect(await ai()).toMatchObject({ engine, connected: true })
        page.ai.refuse('unreachable', engine)
        await page.say()
        expect(await ai()).toMatchObject({ connected: true })

        page.ai.refuse('refused', engine)
        await page.say()
        const refused = await ai()
        expect(refused).toMatchObject({ engine, connected: false })
        expect(refused.problem?.sentence).toContain('Sign in again')

        page.ai.login('refuse')
        await signIn()
        expect(await ai()).toMatchObject({ connected: false })
        page.ai.login('in')
        page.ai.refuse(null, engine)
        await signIn()
        expect(await ai()).toMatchObject({
            engine,
            connected: true,
            problem: null,
        })
    },
)

const chosenOf = async (page: ReturnType<typeof open>) =>
    (await page.read<{ ai: Ai }>('home')).ai

test.each([
    ['claude', 'claude'],
    ['chatgpt', 'codex'],
] as const)(
    'signing out of %s ends its sign-in for good, and it can be signed in again',
    async (way, engine) => {
        const page = open()
        const signIn = async () => {
            const { attempt } = await page.start(way)
            if (way === 'claude')
                await page.post(`${attempt}/code`, { code: CODE })
            else page.ai.allow()
            await ended(page, attempt)
        }
        await signIn()
        expect(await chosenOf(page)).toMatchObject({ engine, connected: true })
        const out = await page.post('sign-out', { engine })
        expect(await out.json()).toMatchObject({ engine, connected: false })
        expect(await chosenOf(page)).toMatchObject({
            engine,
            connected: false,
        })
        expect((await page.post('sign-out', { engine })).status).toBe(409)
        await signIn()
        expect(await chosenOf(page)).toMatchObject({ engine, connected: true })
    },
)

test('removing a key forgets it, and leaves the sign-in that was there before', async () => {
    const page = open({ hosted: true })
    await page.post('key', { key: CLAUDE_KEY })
    const out = await page.post('sign-out', { engine: 'claude' })
    expect(await out.json()).toMatchObject({
        engine: 'claude',
        connected: false,
        billing: null,
    })
    expect(existsSync(join(page.configDir, 'keys/claude'))).toBe(false)

    const own = open()
    own.ai.set('in')
    await own.post('key', { key: CLAUDE_KEY })
    expect(await chosenOf(own)).toMatchObject({ billing: 'key' })
    const left = await own.post('sign-out', { engine: 'claude' })
    expect(await left.json()).toMatchObject({
        connected: true,
        billing: 'plan',
    })
})

test('signing out also ends the sign-in behind a token of the settings', async () => {
    const page = open()
    writeFileSync(page.at('token'), 'TEST-token', { mode: 0o600 })
    writeFileSync(
        join(page.configDir, 'config.toml'),
        `[ai.claude]\ntokenFile = "${page.at('token')}"\n`,
    )
    page.ai.set('in')
    const out = await page.post('sign-out', { engine: 'claude' })
    expect(await out.json()).toMatchObject({ connected: false, billing: null })
    expect(readFileSync(page.at('claude.json'), 'utf8')).toContain('false')
})

test.each([
    ['claude', CLAUDE_KEY],
    ['codex', CHATGPT_KEY],
] as const)(
    'the key the host set for %s cannot be removed from the page, and pays again once the page’s own is',
    async (engine, key) => {
        const page = open({ hosted: true })
        const host = page.at('host-key')
        writeFileSync(host, `${key}host`, { mode: 0o600 })
        writeFileSync(
            join(page.configDir, 'config.toml'),
            `[ai]\nengine = "${engine}"\n[ai.${engine}]\napiKeyFile = "${host}"\n`,
        )
        const { ai } = await loadGlobalSettings(
            realCtx({ quiet: true }),
            page.configDir,
        )
        const paysWith = async () =>
            (
                await (engine === 'claude' ? claudeSecrets : codexSecrets)(
                    ai,
                    page.configDir,
                )
            ).secrets.apiKey
        // Whatever key it runs with, each program says one pays.
        page.ai.set('key', engine)
        const signOut = () => page.post('sign-out', { engine })

        expect(await chosenOf(page)).toMatchObject({
            connected: true,
            billing: 'key',
            keyGiven: false,
        })
        const refused = await signOut()
        expect(refused.status).toBe(409)
        expect(await errorOf(refused)).toContain('not given on this page')
        expect(await paysWith()).toBe(`${key}host`)

        await page.post('key', { key })
        expect(await paysWith()).toBe(key)
        expect(await chosenOf(page)).toMatchObject({ keyGiven: true })
        expect(await (await signOut()).json()).toMatchObject({
            connected: true,
            billing: 'key',
            keyGiven: false,
        })
        expect(await paysWith()).toBe(`${key}host`)
        expect((await signOut()).status).toBe(409)
    },
)

test('removing a key never removes the one given to ChatGPT itself', async () => {
    const page = open()
    page.ai.set('key', 'codex')
    const auth = page.at('codex-home/auth.json')
    const own = readFileSync(auth, 'utf8')
    await page.post('key', { key: CHATGPT_KEY })
    const left = await page.post('sign-out', { engine: 'codex' })
    expect(await left.json()).toMatchObject({ connected: true, billing: 'key' })
    expect(readFileSync(auth, 'utf8')).toBe(own)
    expect(
        await errorOf(await page.post('sign-out', { engine: 'codex' })),
    ).toContain('not given on this page')
    expect(readFileSync(auth, 'utf8')).toBe(own)
})

test('a sign-in the host put there is not one the person can end', async () => {
    const page = open({ hosted: true })
    page.ai.set('in')
    expect((await page.post('sign-out', { engine: 'claude' })).status).toBe(409)
    expect((await page.post('sign-out', { engine: 'TEST' })).status).toBe(400)
    expect(await chosenOf(page)).toMatchObject({ connected: true })
})

test('hosted, a refused sign-in asks for the key that is offered', async () => {
    const page = open({ hosted: true })
    page.ai.set('in')
    page.ai.refuse('refused')
    await page.say()
    expect((await chosenOf(page)).problem).toEqual({
        sentence: 'This sign-in no longer works on your plan. Use a key.',
        command: null,
    })
})

test('giving up another ChatGPT account keeps the one that works', async () => {
    const page = open()
    page.ai.set('in', 'codex')
    mkdirSync(page.at('codex-home/maintain-sign-in-crashed'))
    const auth = page.at('codex-home/auth.json')
    const before = readFileSync(auth, 'utf8')
    const { attempt } = await page.start('chatgpt')
    expect(readFileSync(auth, 'utf8')).toBe(before)
    await page.post(`${attempt}/stop`)
    await until(() => !isAlive(page.pid()))
    await until(() => readdirSync(page.at('codex-home')).length === 1)
    expect(await chosenOf(page)).toMatchObject({
        engine: 'codex',
        connected: true,
    })

    const next = await page.start('chatgpt')
    writeFileSync(auth, before.replace('sam@', 'before@'))
    page.ai.allow()
    await ended(page, next.attempt)
    expect((await page.read<SignIn>(`ways-in/${next.attempt}`)).step).toBe(
        'done',
    )
    expect(readFileSync(auth, 'utf8').trim()).toBe(before)
    await until(() => readdirSync(page.at('codex-home')).length === 1)
})

test('a page that is reloaded finds its sign-in, one that is left ends it', async () => {
    const page = open({ patience: { leaving: 300 } })
    const { attempt } = await page.start('claude')
    await page.post(`${attempt}/leave`)
    expect(await page.read<SignIn>(`ways-in/${attempt}`)).toMatchObject({
        attempt,
        step: 'waiting',
        link: CLAUDE_LINK,
    })
    await Bun.sleep(600)
    expect(isAlive(page.pid())).toBe(true)
    await page.post(`${attempt}/leave`)
    await until(() => !isAlive(page.pid()))
    expect((await page.read<SignIn>(`ways-in/${attempt}`)).step).toBe('failed')
})

test('nothing starts for a stranger, for another site, or in a dry run', async () => {
    const page = open()
    const refusals = [
        { authorization: '' },
        { authorization: 'Bearer TEST-wrong' },
        { authorization: '', origin: 'https://evil.example' },
    ]
    for (const headers of refusals)
        for (const path of [
            'start',
            'key',
            'sign-out',
            'TEST/code',
            'TEST/leave',
            'TEST/stop',
        ])
            expect(
                (await page.post(path, { way: 'claude' }, headers)).status,
            ).toBeOneOf([401, 403])
    for (const path of ['ways-in', 'ways-in/TEST'])
        expect((await fetch(page.url(path))).status).toBe(401)
    const cookie = await page.cookie()
    const { origin } = new URL(page.url(''))
    const signedIn = { authorization: '', cookie, origin }
    for (const headers of [
        { ...signedIn, origin: 'https://evil.example' },
        { ...signedIn, 'x-maintain': '' },
    ])
        for (const path of [
            'start',
            'key',
            'sign-out',
            'TEST/code',
            'TEST/leave',
            'TEST/stop',
        ])
            expect(
                (await page.post(path, { way: 'claude' }, headers)).status,
            ).toBe(403)
    expect(existsSync(page.at('login.pid'))).toBe(false)
    expect((await page.post('start', { way: 'claude' }, signedIn)).status).toBe(
        200,
    )

    const dry = open({ dry: true })
    expect((await dry.post('start', { way: 'claude' })).status).toBe(403)
    expect((await dry.post('key', { key: CLAUDE_KEY })).status).toBe(403)
    expect(existsSync(dry.at('login.pid'))).toBe(false)
})

test('neither the link, the code nor the attempt is written down', async () => {
    const page = open({ mode: 'refuse' })
    const { attempt } = await page.start('claude')
    await page.post(`${attempt}/code`, { code: CODE })
    await ended(page, attempt)
    const db = readFileSync(page.at('data/maintain.db'), 'latin1')
    for (const secret of [CODE, 'oauth/authorize', attempt]) {
        expect(page.said.join('\n')).not.toContain(secret)
        expect(db).not.toContain(secret)
    }
})

const SETPRIV = Bun.which('setpriv')

test.each(['SIGTERM', ...(SETPRIV ? (['SIGKILL'] as const) : [])] as const)(
    'no sign-in outlives the program, ended by %s',
    async (signal) => {
        const { home, setAi } = layOut({ ai: 'out', running: false })
        cleanups.push(() => home.cleanup())
        setAi('out', 'codex')
        const child = spawn(
            'bun',
            [
                join(import.meta.dirname, '../src/cli.ts'),
                ...'start --live --no-open --port 0'.split(' '),
            ],
            {
                env: {
                    ...process.env,
                    ...home.env,
                    MAINTAIN_TOKEN: 'TEST-password',
                    PATH: `${home.env.PATH}:${dirname(SETPRIV ?? '')}`,
                },
            },
        )
        const ended = new Promise((done) => child.on('exit', done))
        cleanups.push(() => child.kill('SIGKILL'))
        const base = await new Promise<string>((found) =>
            child.stdout.on('data', (chunk: Buffer) => {
                const link = /Open (http:\/\/[^/\s]+)/.exec(chunk.toString())
                if (link) found(link[1] as string)
            }),
        )
        const response = await fetch(`${base}/api/ways-in/start`, {
            method: 'POST',
            headers: POSTED,
            body: '{"way":"chatgpt"}',
        })
        expect(((await response.json()) as SignIn).code).toBe(CHATGPT_CODE)
        const pid = Number(readFileSync(join(home.path, 'login.pid'), 'utf8'))
        expect(isAlive(pid)).toBe(true)
        child.kill(signal)
        await ended
        await until(() => !isAlive(pid))
    },
)
