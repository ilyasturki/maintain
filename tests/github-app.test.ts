import { afterEach, expect, test } from 'bun:test'
import {
    existsSync,
    mkdirSync,
    readFileSync,
    rmSync,
    statSync,
    writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import type { GitHub, Idle, Repositories } from '../src/api/product.ts'
import type { QueryEnv } from '../src/api/queries.ts'
import { startServer } from '../src/api/server.ts'
import { withGitAccess } from '../src/core/access.ts'
import { type ExecResult, realCtx } from '../src/core/ctx.ts'
import { openDb } from '../src/core/db.ts'
import { dueRows } from '../src/daemon/scan-phase.ts'
import { DETECTORS } from '../src/detectors/index.ts'
import { dryCtx } from '../src/core/dry.ts'
import { listApps } from '../src/core/registry.ts'
import { setMeta } from '../src/core/meta.ts'
import { startState } from '../src/fix/starts.ts'
import { DEFAULT_INTERVAL_MS, MINUTE_MS } from '../src/core/settings.ts'
import { WATCHERS } from '../src/core/types.ts'
import {
    type Installed,
    PEM,
    SECRET,
    TOKEN,
    fakeGithub,
    signed,
} from './fake-github.ts'
import { githubRepoFixture } from './gh-kit.ts'
import { type Repo, holdDaemon, makeHome, makeRepo } from './kit.ts'
import { seedDb } from './seed.ts'
import { stubEngine } from './stub-engine.ts'

const cleanups: (() => unknown)[] = []
afterEach(async () => {
    for (const clean of cleanups.splice(0).toReversed()) await clean()
})

const NOW = Date.parse('2026-03-10T12:00:00.000Z')
const SHOP: Installed = { id: 42, repositories: ['sam/shop'] }
const PASSWORD = { authorization: 'Bearer TEST-password' }
const POSTED = { ...PASSWORD, 'x-maintain': '1' }

type Options = {
    config?: string
    dry?: boolean
    remotes?: string[]
    env?: Record<string, string>
}

function open(options: Options = {}) {
    const home = makeHome()
    const state = join(home.path, 'state')
    const configDir = join(home.path, 'config')
    mkdirSync(state)
    mkdirSync(configDir)
    writeFileSync(join(configDir, 'config.toml'), options.config ?? '')
    const db = openDb(join(state, 'maintain.db'))
    const repos: Repo[] = (options.remotes ?? ['sam/shop']).map((remote) => {
        const repo = makeRepo({ files: { 'README.md': 'TEST' } })
        githubRepoFixture(repo, `https://github.com/${remote}.git`)
        return repo
    })
    const names = (options.remotes ?? ['sam/shop']).map(
        (remote) => remote.split('/')[1] as string,
    )
    seedDb(db, {
        apps: repos.map((repo, i) => ({
            id: names[i] as string,
            path: repo.path,
            remote: options.remotes?.[i] ?? 'sam/shop',
            focus: 'fix' as const,
            startedAt: new Date(NOW).toISOString(),
        })),
        runs: names.flatMap((app) =>
            WATCHERS.map((watcher) => ({
                app,
                watcher,
                finishedAt: new Date(NOW).toISOString(),
            })),
        ),
    })
    const hub = fakeGithub()
    const said: string[] = []
    let now = NOW
    const real = realCtx({ quiet: true })
    const live = withGitAccess(
        {
            ...real,
            now: () => new Date(now),
            fetch: async (input, init) => hub.answer(new Request(input, init)),
            log: (_level, line) => void said.push(line),
            async exec(cmd, args, opts): Promise<ExecResult> {
                if (cmd !== 'gh') return real.exec(cmd, args, opts)
                const inside = opts?.env?.GH_TOKEN === TOKEN
                return {
                    code: inside ? 0 : 4,
                    stdout: inside ? '[]' : '',
                    stderr: inside ? '' : 'please run: gh auth login',
                    timedOut: false,
                }
            },
        },
        { configDir, env: options.env ?? {}, home: state },
    )
    holdDaemon(state)
    const nudged: string[] = []
    const env: QueryEnv = {
        db,
        ctx: options.dry ? dryCtx(live) : live,
        configDir,
        version: '1',
        home: state,
        engine: stubEngine(),
        runner: {
            nudge: (id) => void nudged.push(id ?? '*'),
            working: () => [],
        },
    }
    const serve = () =>
        startServer({
            env,
            port: 0,
            host: '127.0.0.1',
            uiDir: null,
            token: 'TEST-password',
        })
    let server = serve()
    cleanups.push(
        () => home.cleanup(),
        () => repos.forEach((repo) => repo.cleanup()),
        () => db.close(),
        () => server.stop(true),
    )
    const at = (path: string) => `http://127.0.0.1:${server.port}${path}`
    const read = async <T>(path: string): Promise<T> =>
        (await (await fetch(at(path), { headers: PASSWORD })).json()) as T
    const github = (repository = '') =>
        read<GitHub>(`/api/github?repository=${repository}`)
    // As a browser comes back from GitHub: without the session.
    const visit = async (path: string) => {
        const response = await fetch(at(path), { redirect: 'manual' })
        return { status: response.status, text: await response.text() }
    }
    const post = async (path: string, body: unknown = {}) => {
        const response = await fetch(at(path), {
            method: 'POST',
            headers: POSTED,
            body: JSON.stringify(body),
        })
        return { status: response.status, said: await response.json() }
    }
    const setupForm = async (query = '') => {
        const response = await fetch(at(`/github/setup${query}`), {
            headers: PASSWORD,
        })
        const text = await response.text()
        const unescaped = (part: RegExp) =>
            (part.exec(text)?.[1] ?? '').replace(/&#(\d+);/g, (_, code) =>
                String.fromCharCode(Number(code)),
            )
        const action = unescaped(/action="([^"]+)"/)
        return {
            response,
            action,
            state: action.split('state=')[1] ?? '',
            manifest: JSON.parse(
                unescaped(/name="manifest" value="([^"]+)"/) || 'null',
            ),
        }
    }
    const setUp = async (query = '') => {
        hub.code = 'TEST-code'
        const { state: given } = await setupForm(query)
        return visit(`/github/created?code=TEST-code&state=${given}`)
    }
    const connect = async (...installed: Installed[]) => {
        await setUp()
        hub.installations = installed
        const { said: answer } = await post('/api/github/connect')
        expect(answer).toEqual({ url: null })
    }
    const deliver = (
        event: string,
        body: unknown,
        signature?: string | null,
    ) => {
        const text = JSON.stringify(body)
        const given = signature === undefined ? signed(text) : signature
        return fetch(at('/github/webhook'), {
            method: 'POST',
            headers: {
                'x-github-event': event,
                ...(given && { 'x-hub-signature-256': given }),
            },
            body: text,
        })
    }
    return {
        hub,
        db,
        env,
        said,
        nudged,
        state,
        file: join(state, 'github-app.json'),
        at,
        read,
        github,
        visit,
        post,
        setupForm,
        setUp,
        connect,
        deliver,
        idle: () => read<Idle>('/api/idle'),
        gh: () => env.ctx.exec('gh', ['api', 'x']),
        advance: (ms: number) => {
            now += ms
        },
        restart() {
            server.stop(true)
            server = serve()
        },
    }
}

const push = (repository = 'sam/shop', installation = 42) => ({
    installation: { id: installation },
    repository: { full_name: repository },
})
const stateIn = (url: string) => new URL(url).searchParams.get('state')

test('the host sets the App up in one click, and its key stays in one file nobody else reads', async () => {
    const it = open({ config: '[web]\nbaseUrl = "https://maintain.test"\n' })
    expect((await it.github()).canConnect).toBe(false)
    expect((await fetch(it.at('/github/setup'))).status).toBe(401)
    const { response, action, state, manifest } = await it.setupForm(
        '?organization=sam-co',
    )
    expect(action).toStartWith(
        'https://github.com/organizations/sam-co/settings/apps/new?state=',
    )
    expect(response.headers.get('content-security-policy')).toContain(
        'form-action https://github.com',
    )
    expect(manifest).toMatchObject({
        url: 'https://maintain.test',
        redirect_url: 'https://maintain.test/github/created',
        setup_url: 'https://maintain.test/github/connected',
        hook_attributes: { url: 'https://maintain.test/github/webhook' },
        public: false,
        default_permissions: {
            contents: 'write',
            pull_requests: 'write',
            workflows: 'write',
        },
    })
    const made = await it.visit(`/github/created?code=TEST-code&state=${state}`)
    expect(made.status).toBe(200)
    expect(made.text).toContain(
        'https://github.com/apps/maintain-test/installations/new?state=',
    )
    expect(statSync(it.file).mode & 0o777).toBe(0o600)
    expect(readFileSync(it.file, 'utf8')).not.toContain('TEST-client-secret')
    expect(await it.github()).toMatchObject({ state: 'none', canConnect: true })

    it.hub.installations = [SHOP]
    await it.post('/api/github/connect')
    await it.gh()
    const packed = await fetch(it.at('/api/export'), { headers: PASSWORD })
    const files = await new Bun.Archive(await packed.arrayBuffer()).files()
    const home = await fetch(it.at('/api/home'), { headers: PASSWORD })
    const shown = [
        made.text,
        await home.text(),
        JSON.stringify(await it.github()),
        it.said.join('\n'),
        ...(await Promise.all([...files.values()].map((one) => one.text()))),
    ].join('\n')
    expect([...files.keys()].join()).not.toContain('github')
    const packedDb = join(it.state, 'packed.db')
    writeFileSync(packedDb, await (files.get('maintain.db') as File).bytes())
    const moved = openDb(packedDb)
    expect(
        moved.query("SELECT key FROM meta WHERE key GLOB 'github_*'").all(),
    ).toEqual([])
    moved.close()
    for (const secret of [SECRET, TOKEN, PEM.split('\n')[1] as string])
        expect(shown).not.toContain(secret)
})

test('off an https address, the App is made without deliveries', async () => {
    const it = open()
    const { manifest, action } = await it.setupForm('?public')
    expect(action).toStartWith('https://github.com/settings/apps/new?state=')
    expect(manifest.redirect_url).toBe(it.at('/github/created'))
    expect(manifest.public).toBe(true)
    expect(manifest).not.toHaveProperty('hook_attributes')
    expect(manifest).not.toHaveProperty('default_events')
    const forged = await fetch(it.at('/github/setup?organization=a/../../x"'), {
        headers: PASSWORD,
    })
    expect(forged.status).toBe(400)
    const proxied = await fetch(it.at('/github/setup'), {
        headers: { ...PASSWORD, 'x-forwarded-proto': 'https' },
    })
    const page = await proxied.text()
    expect(page).toContain(it.at('/github/created').replace('http:', 'https:'))
    expect(page).not.toContain('http://127.0.0.1')
})

test('the way back from GitHub opens once, within the hour, for what it was given for', async () => {
    const it = open()
    const refused = async (path: string) => {
        const { status, text } = await it.visit(path)
        expect(status).toBe(403)
        expect(text).toContain('Nothing more to do here')
    }
    for (const page of ['created', 'connected'])
        for (const query of ['', '?state=', '?state=guessed&code=TEST-code'])
            await refused(`/github/${page}${query}`)
    const late = (await it.setupForm()).state
    it.advance(61 * MINUTE_MS)
    await refused(`/github/created?code=TEST-code&state=${late}`)
    expect(existsSync(it.file)).toBe(false)
    expect(it.hub.asked).toEqual([])

    const { state } = await it.setupForm()
    it.restart()
    const made = await it.visit(`/github/created?code=TEST-code&state=${state}`)
    expect(made.status).toBe(200)
    await refused(`/github/created?code=TEST-code&state=${state}`)

    const before = readFileSync(it.file, 'utf8')
    const { said } = await it.post('/api/github/connect')
    const install = stateIn(said.url)
    await refused(`/github/created?code=TEST-code&state=${install}`)
    it.hub.installations = [SHOP]
    await refused('/github/connected?installation_id=42&state=guessed')
    expect(readFileSync(it.file, 'utf8')).toBe(before)
    const back = `/github/connected?installation_id=42&setup_action=install&state=${install}`
    expect((await it.visit(back)).text).toContain('GitHub is connected')
    await refused(back)
})

test('a failed exchange with GitHub leaves nothing behind', async () => {
    const it = open()
    const { state } = await it.setupForm()
    const failed = await it.visit(`/github/created?code=other&state=${state}`)
    expect(failed.status).toBe(502)
    expect(existsSync(it.file)).toBe(false)
})

test('one button connects GitHub, and each way back is told', async () => {
    const it = open()
    expect((await it.post('/api/github/connect')).status).toBe(409)
    await it.setUp()
    expect(await it.github()).toMatchObject({
        state: 'none',
        through: 'computer',
        canConnect: true,
    })
    const { problem } = await it.read<Repositories>('/api/repositories')
    expect(problem).toEqual({
        sentence: 'GitHub is not connected',
        command: null,
    })
    const back = async (query: string) => {
        const { said } = await it.post('/api/github/connect')
        await it.visit(`/github/connected?state=${stateIn(said.url)}${query}`)
        return it.github()
    }
    expect((await back('')).state).toBe('refused')
    expect((await back('&installation_id=999')).state).toBe('refused')
    expect((await back('&setup_action=request')).state).toBe('waiting')
    const { said: again } = await it.post('/api/github/connect')
    it.hub.down = () => new Response(null, { status: 503 })
    const silent = await it.visit(
        `/github/connected?state=${stateIn(again.url)}&installation_id=42`,
    )
    expect(silent.text).toContain('GitHub did not answer')
    it.hub.down = null
    expect((await it.github()).state).toBe('none')
    it.hub.installations = [SHOP]
    const { said } = await it.post('/api/github/connect')
    expect(said).toEqual({ url: null })
    expect(await it.github()).toEqual({
        state: 'connected',
        through: 'app',
        canConnect: true,
        account: 'sam',
        manage: 'https://github.com/settings/installations/42',
        uncovered: [],
        sentence: null,
    })
    expect((await it.gh()).code).toBe(0)
})

test('an App anyone may install never takes an installation the person did not come back with', async () => {
    const it = open()
    await it.setUp('?public')
    it.hub.installations = [{ id: 13, repositories: ['eve/x'], account: 'eve' }]
    const { said } = await it.post('/api/github/connect')
    expect(said.url).toContain('/installations/new?state=')
    expect((await it.github()).state).toBe('none')
})

test('on an App anyone may install, a number typed by hand connects nobody else', async () => {
    const it = open()
    await it.setUp('?public')
    it.hub.installations = [
        SHOP,
        { id: 13, repositories: ['eve/x'], account: 'eve' },
    ]
    it.hub.theirs = [42]
    const comeBack = async (installation: number, code: string) => {
        const { said } = await it.post('/api/github/connect')
        const back = await fetch(
            it.at(
                `/github/connected?installation_id=${installation}&state=${stateIn(said.url)}`,
            ),
            { redirect: 'manual' },
        )
        expect(back.status).toBe(303)
        const signIn = new URL(back.headers.get('location') ?? '')
        expect(signIn.origin + signIn.pathname).toBe(
            'https://github.com/login/oauth/authorize',
        )
        expect(signIn.searchParams.get('client_id')).toBe('TEST-client')
        expect((await it.github()).state).not.toBe('connected')
        return it.visit(
            `/github/authorized?code=${code}&state=${signIn.searchParams.get('state')}`,
        )
    }
    expect((await comeBack(13, 'TEST-user-code')).text).toContain(
        'GitHub was not connected',
    )
    expect((await comeBack(42, 'guessed')).text).toContain(
        'GitHub was not connected',
    )
    expect((await it.github()).state).toBe('refused')
    expect(
        (await it.visit('/github/authorized?code=TEST-user-code&state=guessed'))
            .status,
    ).toBe(403)
    expect((await comeBack(42, 'TEST-user-code')).text).toContain(
        'GitHub is connected',
    )
    expect((await it.github()).state).toBe('connected')
})

test('an App anyone may install, made without a sign-in of its own, is to be set up again', async () => {
    const it = open()
    await it.setUp('?public')
    const kept = JSON.parse(readFileSync(it.file, 'utf8')) as object
    writeFileSync(
        it.file,
        JSON.stringify({
            ...kept,
            clientId: undefined,
            clientSecret: undefined,
        }),
    )
    const told = await it.github()
    expect(told.canConnect).toBe(false)
    expect(told.sentence).toContain('set it up again')
    const refused = await it.post('/api/github/connect')
    expect(refused.status).toBe(409)
    expect(refused.said.error).toContain('set it up again')
})

test('a project GitHub does not show is named, and cannot be added', async () => {
    const it = open({ remotes: ['sam/shop', 'sam/blog'] })
    await it.connect(SHOP)
    const told = await it.github('sam/notes')
    expect(told.uncovered.toSorted()).toEqual(['sam/blog', 'sam/notes'])
    expect(told.sentence).toContain('Choose it on GitHub')
    const added = await it.post('/api/setup/start', {
        address: 'https://github.com/sam/notes',
        focus: 'fix',
    })
    expect(added.status).toBe(400)
    expect(added.said.error).toContain('Choose it on GitHub')
    expect(listApps(it.db)).toHaveLength(2)
    rmSync(listApps(it.db)[0]?.path as string, { recursive: true })
    expect((await it.github()).state).toBe('connected')
})

test('an App removed, suspended or deleted on GitHub is told, and can be connected again', async () => {
    const it = open()
    await it.connect(SHOP)
    it.hub.installations = [{ ...SHOP, suspended: true }]
    expect(await it.github()).toMatchObject({
        state: 'removed',
        manage: 'https://github.com/settings/installations/42',
    })
    it.hub.installations = []
    expect(await it.github()).toMatchObject({
        state: 'removed',
        canConnect: true,
    })
    it.hub.down = () => new Response(null, { status: 503 })
    expect((await it.github()).state).toBe('connected')
    it.hub.down = () =>
        new Response('{}', { status: 403, headers: { 'retry-after': '60' } })
    expect((await it.github()).state).toBe('connected')
    it.hub.down = null
    it.hub.installations = [{ ...SHOP, id: 43 }]
    await it.post('/api/github/connect')
    expect((await it.github()).state).toBe('connected')
    it.hub.appGone = true
    expect(await it.github()).toMatchObject({
        state: 'removed',
        canConnect: false,
    })
})

test('a token of the settings wins, and leaves nothing to connect', async () => {
    const it = open({ env: { MAINTAIN_GIT_TOKEN_COMMAND: 'echo TEST-own' } })
    await it.setUp()
    it.hub.installations = [SHOP]
    expect((await it.post('/api/github/connect')).status).toBe(409)
    expect(await it.github()).toMatchObject({
        through: 'token',
        canConnect: false,
    })
})

test('a dry run reaches no GitHub and makes no App', async () => {
    const it = open({ dry: true })
    expect((await it.setupForm()).response.status).toBe(403)
    expect((await it.post('/api/github/connect')).status).toBe(403)
    expect(it.hub.asked).toEqual([])
    expect(await it.github()).toMatchObject({ canConnect: false })
})

test('only what GitHub signed is taken in', async () => {
    const it = open()
    const vector = (signature: string, body = 'Hello, World!') =>
        fetch(it.at('/github/webhook'), {
            method: 'POST',
            headers: { 'x-hub-signature-256': signature },
            body,
        })
    const GITHUBS =
        'sha256=757107ea0eb2509fc211221cce984b8a37570b6d7586c22c46f4379c8b043e17'
    expect((await vector(GITHUBS)).status).toBe(401)
    await it.connect(SHOP)
    // Past the signature, it is not a delivery.
    expect((await vector(GITHUBS)).status).toBe(400)
    expect((await vector(GITHUBS, 'Hello, World?')).status).toBe(401)
    it.nudged.length = 0
    const body = push()
    for (const signature of [
        null,
        '',
        'sha256=',
        signed(JSON.stringify(body), 'other'),
        signed(JSON.stringify(body)).slice(7),
    ])
        expect((await it.deliver('push', body, signature)).status).toBe(401)
    expect((await fetch(it.at('/github/webhook'))).status).toBe(405)
    const big = 'x'.repeat(5 * 1024 * 1024 + 1)
    expect((await vector(signed(big), big)).status).toBe(413)
    expect(it.nudged).toEqual([])
})

test('an App without a secret takes no delivery at all', async () => {
    const it = open()
    it.hub.secret = null
    await it.connect(SHOP)
    const body = push()
    const empty = signed(JSON.stringify(body), '')
    expect((await it.deliver('push', body, empty)).status).toBe(401)
})

test('a delivery wakes the look at its app, then the machine sleeps for a day', async () => {
    const it = open({
        remotes: ['sam/shop', 'sam/blog'],
        config: '[schedule]\nsecurity = "3d"\ndeps = "3d"\nhygiene = "3d"\njobs = "3d"\nprod = "3d"\nrelease = "3d"\n[watchers]\nreview = false\n',
    })
    it.advance(1000)
    await it.connect({ id: 42, repositories: ['sam/shop', 'sam/blog'] })
    const looked = (ok = true) => {
        it.advance(1000)
        seedDb(it.db, {
            runs: ['shop', 'blog'].map((app) => ({
                app,
                watcher: 'ci' as const,
                ok,
                finishedAt: it.env.ctx.now().toISOString(),
            })),
        })
    }
    const sleeps = async () => {
        const { idle, nextWorkAt } = await it.idle()
        const left =
            Date.parse(nextWorkAt as string) - it.env.ctx.now().getTime()
        return { idle, minutes: Math.round(left / MINUTE_MS) }
    }
    expect((await it.idle()).idle).toBe(false)
    looked()
    expect(await sleeps()).toEqual({
        idle: true,
        minutes: DEFAULT_INTERVAL_MS.ci / MINUTE_MS,
    })
    it.advance(1000)
    it.nudged.length = 0

    expect((await it.deliver('push', push('sam/shop', 99))).status).toBe(202)
    expect((await it.idle()).idle).toBe(true)
    expect((await sleeps()).minutes).toBe(15)
    const early = { ...push(), action: 'requested' }
    expect((await it.deliver('workflow_run', early)).status).toBe(202)
    expect(it.nudged).toEqual([])
    expect(await sleeps()).toEqual({ idle: true, minutes: 1440 })

    const done = { ...push('Sam/Shop'), action: 'completed' }
    expect((await it.deliver('workflow_run', done)).status).toBe(202)
    expect(it.nudged).toEqual(['shop'])
    expect((await it.idle()).idle).toBe(false)
    looked()
    expect(await sleeps()).toEqual({ idle: true, minutes: 1440 })

    // The same signed delivery, sent again.
    expect((await it.deliver('workflow_run', done)).status).toBe(202)
    expect(it.nudged).toEqual(['shop'])
    expect((await it.idle()).idle).toBe(true)

    looked(false)
    expect((await sleeps()).minutes).toBe(30)
    looked()

    const gone = { installation: { id: 42 } }
    for (const action of ['suspend', 'deleted']) {
        await it.deliver('push', push('sam/other'))
        expect((await sleeps()).minutes).toBe(1440)
        await it.deliver('installation', { ...gone, action })
        expect((await sleeps()).minutes).toBe(15)
    }
})

test('an app of an account GitHub does not tell of is still looked at as often', async () => {
    const it = open({ remotes: ['sam/shop', 'acme/site'] })
    await it.connect(SHOP)
    await it.deliver('push', push())
    const { rows } = await dueRows(
        it.db,
        it.env.ctx,
        it.env.configDir,
        DETECTORS,
    )
    const every = (id: string) =>
        rows.find((row) => row.appId === id && row.watcher === 'ci')?.nextRun
    expect(every('site')).toBe(
        new Date(NOW + DEFAULT_INTERVAL_MS.ci).toISOString(),
    )
})

test('a look GitHub asked for is work due, even while the AI waits for its next week', async () => {
    const it = open()
    await it.connect(SHOP)
    const resetsAt = new Date(NOW + 48 * 60 * MINUTE_MS).toISOString()
    seedDb(it.db, {
        allowance: [
            { span: 'week', usedPercent: 99, spentUsd: null, resetsAt },
        ],
    })
    expect(await it.idle()).toEqual({ idle: true, nextWorkAt: resetsAt })
    it.advance(1000)
    const checked = { at: new Date(NOW).toISOString(), key: '', trouble: null }
    setMeta(it.db, 'start:shop', JSON.stringify(checked))
    await it.deliver('push', push())
    expect((await it.idle()).idle).toBe(false)
    // Whether it still starts is seen again now, not within the hour.
    expect(startState(it.db, 'shop')?.at).toBe(new Date(0).toISOString())
})

test('the morning summary is work due, so a machine asleep wakes to send it', async () => {
    const it = open({
        config: '[notify]\nheartbeat = true\n[notify.webhook]\nurl = "http://127.0.0.1:9/"\n',
    })
    await it.connect(SHOP)
    const resetsAt = new Date(NOW + 48 * 60 * MINUTE_MS).toISOString()
    seedDb(it.db, {
        allowance: [
            { span: 'week', usedPercent: 99, spentUsd: null, resetsAt },
        ],
    })
    expect((await it.idle()).idle).toBe(false)
    setMeta(it.db, 'digest_day', '2026-03-10')
    expect(await it.idle()).toEqual({
        idle: true,
        nextWorkAt: '2026-03-11T09:00:00.000Z',
    })
})
