import { afterEach, expect, test } from 'bun:test'
import { renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { changeOf } from '../src/api/change.ts'
import { homeOf, projectOf } from '../src/api/home.ts'
import type { QueryEnv } from '../src/api/queries.ts'
import { createRequest, patchChange, settleStop } from '../src/core/changes.ts'
import { addCopy } from '../src/core/copies.ts'
import { getFinding, setIntent } from '../src/core/finding.ts'
import { onlineState, refreshApp } from '../src/core/online.ts'
import { setFocus, setFreedom } from '../src/core/registry.ts'
import { FREEDOMS, type Intent } from '../src/core/types.ts'
import { daemonLockPath } from '../src/daemon/lock.ts'
import { followDeliveries } from '../src/fix/deliver.ts'
import { ENDINGS } from '../src/fix/endings.ts'
import { attemptFix, processIntent, processQueue } from '../src/fix/index.ts'
import { giveUpIntent } from '../src/fix/intents.ts'
import { acquireLock } from '../src/fix/lock.ts'
import { REDO } from '../src/fix/stuck.ts'
import { type World, makeWorld } from './fixkit.ts'
import { git, makeRepo } from './kit.ts'
import { type Turn, scriptedEngine } from './scripted-engine.ts'

const cleanups: (() => unknown)[] = []
afterEach(async () => {
    for (const clean of cleanups.splice(0).toReversed()) await clean()
})

const TICK_MS = 60_000

const write =
    (name: string, text: string): Turn =>
    ({ cwd }) => {
        writeFileSync(join(cwd, name), text)
        return {}
    }

async function world(): Promise<World> {
    const w = await makeWorld({ detectors: [], ownerCheckedOut: true })
    cleanups.push(() => w.cleanup())
    const added = await addCopy(
        w.db,
        w.ctx,
        w.env.home,
        w.repo.remotePath as string,
    )
    w.app = setFocus(w.db, w.ctx, added.app, 'build')
    return w
}

const later = (w: World, ms: number) => {
    w.clock.at = new Date(w.clock.at.getTime() + ms)
}

async function build(w: World, text: string, turn: Turn): Promise<string> {
    w.env.engine = scriptedEngine(turn)
    const id = createRequest(w.db, w.app.id, text, w.clock.at)
    expect((await attemptFix(w.env, id)).status).toBe('proposed')
    return id
}

async function decide(w: World, id: string, intent: Intent) {
    setIntent(w.db, id, intent, { actor: 'user', now: w.clock.at })
    const result = await processIntent(w.env, id)
    giveUpIntent(w.env, result)
    return result
}

const query = (w: World) => ({ ...w.env, version: '1' }) as unknown as QueryEnv

async function threeOnline(w: World): Promise<void> {
    for (const name of ['one', 'two', 'three']) {
        const id = await build(w, name, write(`${name}.txt`, `${name}\n`))
        expect((await decide(w, id, 'approve')).status).toBe('done')
        later(w, TICK_MS)
    }
    const other = makeRepo({ name: 'other' })
    cleanups.push(() => other.cleanup())
    other.git('fetch', '-q', w.repo.remotePath as string, 'main')
    other.git('reset', '-q', '--hard', 'FETCH_HEAD')
    other.commit('feat: from elsewhere', { 'other.txt': 'x\n' })
    other.git('push', '-q', w.repo.remotePath as string, 'HEAD:main')
}

async function fetchesOverTenTicks(w: World): Promise<number> {
    let fetches = 0
    w.hooks.afterExec = (cmd, args) => {
        if (cmd === 'git' && args.includes('fetch')) fetches++
    }
    for (let tick = 0; tick < 10; tick++) {
        later(w, TICK_MS)
        await followDeliveries(w.env)
        await processQueue(w.ctx, w.env)
    }
    return fetches
}

test('following what went online costs no fetch, however many changes there are', async () => {
    const w = await world()
    await threeOnline(w)
    expect(await fetchesOverTenTicks(w)).toBe(0)
})

test('while the place is away, ten ticks ask it no more than its own retry', async () => {
    const w = await world()
    await threeOnline(w)
    const remote = w.repo.remotePath as string
    renameSync(remote, `${remote}.away`)
    createRequest(w.db, w.app.id, 'Add a page', w.clock.at)
    expect(await fetchesOverTenTicks(w)).toBeLessThanOrEqual(2)
    expect(onlineState(w.db, w.app.id)?.tries).toBeLessThanOrEqual(2)
})

test('an app that cannot be reached promises nothing, and gives one time everywhere', async () => {
    const w = await world()
    const ready = await build(w, 'Add a page', write('page.html', 'new\n'))
    const remote = w.repo.remotePath as string
    renameSync(remote, `${remote}.away`)
    later(w, TICK_MS)
    expect((await decide(w, ready, 'approve')).status).toBe('skipped')
    const lock = acquireLock(daemonLockPath(w.env.home), w.clock.at)
    cleanups.push(() => lock?.release())
    const env = query(w)
    expect(await changeOf(env, ready)).toMatchObject({
        state: 'ready',
        failure: {
            sentence: ENDINGS.unreachable.failure,
            next: ENDINGS.unreachable.failureNext,
        },
    })
    const asked = createRequest(w.db, w.app.id, 'Add a map', w.clock.at)
    const { next } = await changeOf(env, asked)
    const { trouble } = await projectOf(env, w.app.id)
    const time = /\d\d:\d\d/
    expect(trouble).toMatch(time)
    expect(next).toContain(`tries again at ${trouble?.match(time)?.[0]}`)
    expect(next).not.toContain('in a moment')
})

test('a failed Undo is told as past once the place answers again', async () => {
    const w = await world()
    const id = await build(w, 'Add a page', write('page.html', 'new\n'))
    expect((await decide(w, id, 'approve')).status).toBe('done')
    const remote = w.repo.remotePath as string
    renameSync(remote, `${remote}.away`)
    later(w, TICK_MS)
    await decide(w, id, 'undo')
    const shown = async () => await changeOf(query(w), id)
    expect((await shown()).failure?.sentence).toBe(ENDINGS.unreachable.failure)
    renameSync(`${remote}.away`, remote)
    later(w, 24 * 60 * TICK_MS)
    await refreshApp(w.db, w.ctx, w.app)
    expect(await shown()).toMatchObject({
        canUndo: true,
        failure: {
            sentence:
                'It was not undone: the place your app is kept did not answer then. It does now.',
            next: 'You can undo it again.',
        },
    })
    expect((await decide(w, id, 'undo')).status).toBe('done')
    expect((await shown()).failure).toBeNull()
})

test('what someone added to a waiting change is checked, said and asked about, at every level', async () => {
    for (const freedom of FREEDOMS) {
        const w = await makeWorld({ detectors: [], remote: false })
        cleanups.push(() => w.cleanup())
        w.app = setFocus(w.db, w.ctx, w.app, 'build')
        w.app = setFreedom(w.db, w.ctx, w.app, 'ask')
        const id = await build(w, 'Add a page', write('page.html', 'new\n'))
        w.app = setFreedom(w.db, w.ctx, w.app, freedom)
        const branch = getFinding(w.db, id)?.branch as string
        const dir = w.kept()
        git(dir, 'checkout', '-q', branch)
        writeFileSync(join(dir, 'cakes.html'), 'cakes\n')
        git(dir, 'add', '-A')
        git(dir, 'commit', '-q', '-m', 'feat: cakes')
        git(dir, 'checkout', '-q', 'main')

        await processQueue(w.ctx, w.env)
        expect((await decide(w, id, 'approve')).status).toBe('skipped')
        const asked = await changeOf(query(w), id)
        expect(asked).toMatchObject({
            state: 'ready',
            failure: { sentence: ENDINGS.othersAdded.failure },
        })
        expect(
            asked.technical.files.map(({ path }) => path).toSorted(),
        ).toEqual(['cakes.html', 'page.html'])
        await processQueue(w.ctx, w.env)
        expect((await changeOf(query(w), id)).state).toBe('ready')
        expect((await decide(w, id, 'approve')).status).toBe('done')
        expect((await changeOf(query(w), id)).failure).toBeNull()
    }
})

test('a change redone, then undone, keeps its title and why it was made', async () => {
    const w = await world()
    const id = await build(w, 'add a page plz', write('page.html', 'new\n'))
    patchChange(w.db, id, { what: 'A new page', why: REDO.moved })
    const shown = () => changeOf(query(w), id)
    expect((await shown()).why).toContain('it was done again')
    expect((await decide(w, id, 'approve')).status).toBe('done')
    const settled = { what: 'A new page', why: 'You asked for it.' }
    expect(await shown()).toMatchObject({ state: 'online', ...settled })
    expect((await decide(w, id, 'undo')).status).toBe('done')
    expect(await shown()).toMatchObject({ state: 'undone', ...settled })
})

test('a change set aside is listed on its app, and not as news on Home', async () => {
    const w = await world()
    const said = await build(w, 'Add a page', write('page.html', 'new\n'))
    expect((await decide(w, said, 'reject')).status).toBe('done')
    const stopped = createRequest(w.db, w.app.id, 'Add a map', w.clock.at)
    patchChange(w.db, stopped, { refusedAt: w.clock.at.toISOString() })
    settleStop(w.db, stopped, w.clock.at)
    const { done } = await projectOf(query(w), w.app.id)
    expect(done.map(({ id, state }) => [id, state]).toSorted()).toEqual(
        [
            [said, 'refused'],
            [stopped, 'refused'],
        ].toSorted(),
    )
    expect((await homeOf(query(w))).done).toEqual([])
})
