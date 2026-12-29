import { afterEach, expect, test } from 'bun:test'
import { startServer } from '../src/api/server.ts'
import type { Change, Home } from '../src/api/product.ts'
import { createRequest, getChange } from '../src/core/changes.ts'
import { getFinding, setIntent } from '../src/core/finding.ts'
import { runEventsAfter } from '../src/core/live.ts'
import { getMeta, setMeta } from '../src/core/meta.ts'
import {
    addApp,
    setFocus,
    setFreedom,
    setPaused,
    type App,
} from '../src/core/registry.ts'
import { acquireLock, daemonLockPath } from '../src/daemon/lock.ts'
import { type Runner, startRunner } from '../src/daemon/runner.ts'
import { SCANS_WAITING_KEY } from '../src/daemon/scan-phase.ts'
import { BASE_FILES, type World, makeWorld, staleVersion } from './fixkit.ts'
import { type Repo, makeRepo } from './kit.ts'
import { realCtx } from '../src/core/ctx.ts'
import { sandboxAvailable } from '../src/fix/sandbox.ts'
import { isLocked } from '../src/fix/lock.ts'
import { type StubEngine, stubEngine, until } from './stub-engine.ts'

const cleanups: (() => unknown)[] = []
afterEach(async () => {
    for (const clean of cleanups.splice(0).toReversed()) await clean()
})

const NEVER_ANSWERS = {
    ...BASE_FILES,
    'package.json': '{"name":"slow","scripts":{"start":"bun slow.js"}}',
    'slow.js': 'setInterval(() => {}, 1000)',
}

type Bench = {
    world: World
    engine: StubEngine
    runner: Runner
    second: { app: App; repo: Repo }
    lines: string[]
    stop(): Promise<void>
}

async function bench(
    options: {
        load?: number
        globalConfig?: string
        started?: boolean
        opened?: boolean
    } = {},
): Promise<Bench> {
    const world = await makeWorld({
        detectors: [staleVersion(undefined, 'agent')],
        globalConfig: options.globalConfig,
        mode: null,
    })
    cleanups.push(() => world.cleanup())
    const repo = makeRepo({
        files: options.opened ? NEVER_ANSWERS : BASE_FILES,
        remote: true,
        name: 'second',
    })
    cleanups.push(() => repo.cleanup())
    let { app } = await addApp(world.db, world.ctx, repo.path)
    repo.git('checkout', '-q', '-b', 'wip')
    for (const one of options.started === false ? [] : [world.app, app]) {
        const chosen = setFocus(world.db, world.ctx, one, 'maintain')
        const free = setFreedom(world.db, world.ctx, chosen, 'ask')
        if (one.id === app.id) app = free
    }
    const engine = stubEngine()
    engine.hold()
    const controller = new AbortController()
    const lines: string[] = []
    const { home, configDir, db, ctx, detectors } = world.env
    const lock = acquireLock(daemonLockPath(home), new Date())
    const runner = startRunner({
        env: {
            db,
            ctx,
            home,
            configDir,
            detectors,
            load: () => ({ load1: options.load ?? 0, cpus: 1 }),
            fix: {
                engine,
                sandbox: options.opened ?? false,
                allowUnsandboxed: true,
                sleep: async () => {},
            },
        },
        signal: controller.signal,
        intervalMs: 20,
        pollMs: 5,
        log: (level, line) => lines.push(`${level} ${line}`),
    })
    const stop = async (): Promise<void> => {
        controller.abort()
        await runner.stopped
        lock?.release()
    }
    cleanups.push(stop)
    return { world, engine, runner, second: { app, repo }, lines, stop }
}

function serve({ world, engine, runner }: Bench): string {
    const server = startServer({
        env: {
            db: world.db,
            ctx: world.ctx,
            home: world.env.home,
            configDir: world.env.configDir,
            version: '1',
            engine,
            runner,
        },
        port: 0,
        host: '127.0.0.1',
        uiDir: null,
        token: null,
    })
    cleanups.push(() => server.stop(true))
    return `http://127.0.0.1:${server.port}`
}

test('two apps are worked on at once, one agent each, and the page answers meanwhile', async () => {
    const b = await bench()
    const base = serve(b)
    const owners = (): string[] =>
        [b.world.repo, b.second.repo].map((repo) =>
            [
                repo.git('status', '--porcelain'),
                repo.git('rev-parse', 'HEAD', 'main'),
            ].join('\n'),
        )
    const before = owners()
    createRequest(b.world.db, b.world.app.id, 'Add search', new Date())
    await until('both agents run', () => b.engine.runs.length === 2)
    await Bun.sleep(100)
    expect(b.engine.runs).toHaveLength(2)
    expect(b.runner.working().toSorted()).toEqual(
        [b.world.app.id, b.second.app.id].toSorted(),
    )
    const home = (await (await fetch(`${base}/api/home`)).json()) as Home
    expect(home.status.running).toBe(true)
    expect(home.status.sentence).toBe('Working on 2 apps')
    expect(home.status.now.map((n) => n.step)).toEqual(['changing', 'changing'])
    expect(home.apps.map((a) => a.state)).toEqual(['working', 'working'])

    b.engine.release()
    await until('both changes are ready', async () => {
        const now = (await (await fetch(`${base}/api/home`)).json()) as Home
        return now.needsYou.filter((n) => n.type === 'ready').length >= 2
    })
    expect(owners()).toEqual(before)
}, 30_000)

test('one app at a time when the owner says so', async () => {
    const b = await bench({ globalConfig: '[daemon]\nappsAtOnce = 1\n' })
    await until('an agent runs', () => b.engine.runs.length === 1)
    await Bun.sleep(150)
    expect(b.engine.runs).toHaveLength(1)
}, 30_000)

test('what is typed becomes a change whose steps move, on the page alone', async () => {
    const b = await bench()
    const base = serve(b)
    b.engine.release()
    const answer = await fetch(`${base}/api/projects/${b.world.app.id}/ask`, {
        method: 'POST',
        headers: { 'x-maintain': '1', origin: base },
        body: JSON.stringify({ text: 'Add search' }),
    })
    const asked = (await answer.json()) as Change
    expect(asked).toMatchObject({ kind: 'new', asked: true })
    expect(['planned', 'working']).toContain(asked.state)
    const read = async () =>
        (await (
            await fetch(`${base}/api/changes/${asked.id}`)
        ).json()) as Change
    await until('it is ready', async () => (await read()).state === 'ready')
    expect((await read()).step).toBe('waiting')
    const steps = runEventsAfter(b.world.db, 0, asked.id, 100)
        .filter((e) => e.kind === 'step')
        .map((e) => e.step)
    expect(steps).toEqual(['understanding', 'changing', 'checking', 'waiting'])
}, 30_000)

test('pausing an app stops its agent and leaves the other one working', async () => {
    const b = await bench()
    await until('both agents run', () => b.engine.runs.length === 2)
    setPaused(b.world.db, b.world.ctx, b.world.app, true)
    b.runner.nudge()
    await until(
        'the paused one stopped',
        () => !b.runner.working().includes(b.world.app.id),
    )
    const id = b.world.db
        .query<{ id: string }, [string]>(
            'SELECT id FROM findings WHERE app_id = ?',
        )
        .get(b.world.app.id)?.id as string
    expect(getFinding(b.world.db, id)).toMatchObject({
        state: 'open',
        attempts: 0,
    })
    expect(getChange(b.world.db, id).failure).toBeNull()
    expect(b.runner.working()).toEqual([b.second.app.id])
    await Bun.sleep(100)
    expect(b.engine.runs).toHaveLength(2)
}, 30_000)

test('paused again after a resume, an app that was carrying out an order stops its agent', async () => {
    const b = await bench()
    const { db, ctx, app } = b.world
    b.engine.release()
    const ask = (text: string) => createRequest(db, app.id, text, new Date())
    const first = ask('Add search')
    await until('all is ready', () =>
        db
            .query<{ state: string }, []>('SELECT state FROM findings')
            .all()
            .every(({ state }) => state === 'proposed'),
    )
    b.engine.hold()
    setPaused(db, ctx, app, true)
    await until('nothing runs', () => b.runner.working().length === 0)
    ask('Add search again')
    const before = b.engine.runs.length
    const { exec } = ctx
    ctx.exec = (cmd, args, options) => {
        if (args.includes('push')) setPaused(db, ctx, app, false)
        return exec(cmd, args, options)
    }
    cleanups.push(() => void (ctx.exec = exec))
    setIntent(db, first, 'approve', { actor: 'user', now: new Date() })
    b.runner.nudge(app.id)
    await until('its agent runs', () => b.engine.runs.length > before)
    await Bun.sleep(100)
    setPaused(db, ctx, app, true)
    b.runner.nudge()
    await until('it stopped', () => !b.runner.working().includes(app.id), 500)
}, 60_000)

test('stopping the program stops the agents and puts their work back in line', async () => {
    const b = await bench()
    await until('both agents run', () => b.engine.runs.length === 2)
    await b.stop()
    expect(
        b.world.db.query('SELECT DISTINCT state FROM findings').all(),
    ).toEqual([{ state: 'open' }])
}, 30_000)

test('a busy machine delays the scans, says so, and still does what was asked', async () => {
    const b = await bench({ load: 50 })
    b.engine.release()
    createRequest(b.world.db, b.world.app.id, 'Add search', new Date())
    await until('the request is worked on', () => b.engine.runs.length === 1)
    expect(getMeta(b.world.db, SCANS_WAITING_KEY)).not.toBeNull()
    const scans = (): unknown =>
        b.world.db.query('SELECT count(*) AS n FROM runs').get()
    expect(scans()).toEqual({ n: 0 })
    b.world.clock.at = new Date(b.world.clock.at.getTime() + 31 * 60_000)
    await until('the scans run anyway', () => (scans() as { n: number }).n > 0)
}, 30_000)

test('work now looks again, at what was only planned for later too', async () => {
    const b = await bench({ started: false })
    const runs = (): number =>
        b.world.db
            .query<{ n: number }, []>('SELECT count(*) AS n FROM runs')
            .get()?.n ?? 0
    await until('both were looked at', () => runs() > 0)
    await Bun.sleep(200)
    const before = runs()
    await Bun.sleep(100)
    expect(runs()).toBe(before)
    b.runner.workNow()
    await until('both are looked at again', () => runs() === before * 2)
}, 30_000)

test('an app with no job chosen is never worked on', async () => {
    const b = await bench({ started: false })
    await until('both were looked at', () =>
        Boolean(
            b.world.db
                .query('SELECT count(DISTINCT app_id) = 2 AS ok FROM findings')
                .get(),
        ),
    )
    await Bun.sleep(200)
    expect(b.engine.runs).toHaveLength(0)
}, 30_000)

test('two apps cannot both spend what is left of the daily budget', async () => {
    const b = await bench({ globalConfig: '[fix]\ndailyBudgetUsd = 2\n' })
    await until('an agent runs', () => b.engine.runs.length === 1)
    await Bun.sleep(200)
    expect(b.engine.runs).toHaveLength(1)
}, 30_000)

test('a mode set in the config alone starts nothing on an app without a job', async () => {
    const b = await bench({
        started: false,
        globalConfig: '[policy]\nmode = "auto"\n',
    })
    b.engine.release()
    setMeta(b.world.db, 'review_anchor', '2026-01-01T00:00:00.000Z')
    await until(
        'the app is looked over',
        () => b.world.db.query('SELECT 1 FROM findings LIMIT 1').get() !== null,
    )
    await Bun.sleep(500)
    expect(b.engine.runs).toEqual([])
    expect(b.world.db.query('SELECT 1 FROM attempts').get()).toBeNull()
}, 30_000)

test('put online and undo are carried out at once while everything is paused', async () => {
    const b = await bench()
    const base = serve(b)
    const post = async (path: string): Promise<number> =>
        (
            await fetch(`${base}/api${path}`, {
                method: 'POST',
                headers: { 'x-maintain': '1', origin: base },
            })
        ).status
    b.engine.release()
    const id = createRequest(
        b.world.db,
        b.world.app.id,
        'Add search',
        new Date(),
    )
    const state = async (): Promise<string> =>
        ((await (await fetch(`${base}/api/changes/${id}`)).json()) as Change)
            .state
    await until('the change is ready', async () => (await state()) === 'ready')
    expect(await post('/home/pause')).toBe(200)
    expect(await post(`/changes/${id}/online`)).toBe(200)
    await until('it is online', async () => (await state()) === 'online')
    expect(await post(`/changes/${id}/undo`)).toBe(200)
    await until('it is undone', async () => (await state()) === 'undone')
}, 60_000)

const posting =
    (base: string) =>
    async (path: string): Promise<number> =>
        (
            await fetch(`${base}/api${path}`, {
                method: 'POST',
                headers: { 'x-maintain': '1', origin: base },
            })
        ).status

test('a change being made is stopped from its page, set aside, and brought back', async () => {
    const b = await bench()
    const base = serve(b)
    const post = posting(base)
    await until('both agents run', () => b.engine.runs.length === 2)
    const { id } = b.world.db
        .query<{ id: string }, [string]>(
            "SELECT id FROM findings WHERE app_id = ? AND state = 'fixing'",
        )
        .get(b.world.app.id) as { id: string }
    const read = async () =>
        (await (await fetch(`${base}/api/changes/${id}`)).json()) as Change
    expect(await read()).toMatchObject({ state: 'working', stopping: false })
    expect(await post(`/changes/${id}/refuse`)).toBe(409)
    expect(await post(`/changes/${id}/stop`)).toBe(200)
    await until(
        'it is set aside',
        async () => (await read()).state === 'refused',
    )
    expect(await read()).toMatchObject({ stopping: false, failure: null })
    expect(b.runner.working()).toEqual([b.second.app.id])
    await Bun.sleep(100)
    expect(b.engine.runs).toHaveLength(2)
    expect(await post(`/changes/${id}/stop`)).toBe(409)

    b.engine.release()
    expect(await post(`/changes/${id}/retry`)).toBe(200)
    await until('it is made', async () => (await read()).state === 'ready')
}, 30_000)

test('an app being worked on is removed once its work has ended', async () => {
    const b = await bench()
    const post = posting(serve(b))
    await until('both agents run', () => b.engine.runs.length === 2)
    expect(await post(`/projects/${b.world.app.id}/remove`)).toBe(200)
    expect(b.runner.working()).toEqual([b.second.app.id])
    expect(b.world.db.query('SELECT id FROM apps').all()).toEqual([
        { id: b.second.app.id },
    ])
}, 30_000)

test.skipIf(!(await sandboxAvailable(realCtx({ quiet: true }))))(
    'opening an app for its picture holds back neither its first look nor its work',
    async () => {
        const b = await bench({ opened: true })
        const { home } = b.world.env
        const opening = () =>
            isLocked(`${home}/desks/start/${b.second.app.id}.lock`)
        await until('it is being opened', opening)
        createRequest(b.world.db, b.second.app.id, 'Add search', new Date())
        b.runner.nudge(b.second.app.id)
        await until('its agent runs', () => b.engine.runs.length > 0)
        await until(
            'it was looked over',
            () =>
                b.world.db
                    .query('SELECT 1 FROM runs WHERE app_id = ?')
                    .get(b.second.app.id) !== null,
        )
        expect(opening()).toBe(true)
        b.engine.release()
    },
    60_000,
)
