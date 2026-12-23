import { afterEach, expect, test } from 'bun:test'
import { existsSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { changeOf } from '../src/api/change.ts'
import { isPlain } from '../src/api/sentences.ts'
import {
    changeState,
    createRequest,
    getChange,
    patchChange,
} from '../src/core/changes.ts'
import { addCopy } from '../src/core/copies.ts'
import { getFinding, setIntent } from '../src/core/finding.ts'
import type { Intent } from '../src/core/types.ts'
import {
    listApps,
    setFocus,
    setFreedom,
    typeUrl,
} from '../src/core/registry.ts'
import { startRunner } from '../src/daemon/runner.ts'
import { ENDINGS, missingProgram } from '../src/fix/endings.ts'
import { followDeliveries } from '../src/fix/deliver.ts'
import { attemptFix, processIntent, processQueue } from '../src/fix/index.ts'
import { giveUpIntent } from '../src/fix/intents.ts'
import { ALREADY_RED, BIG_JUMP } from '../src/fix/verdict.ts'
import {
    type World,
    type WorldOptions,
    fail,
    fakeGithub,
    makeWorld,
    staleVersion,
} from './fixkit.ts'
import { makeRepo } from './kit.ts'
import { type Turn, scriptedEngine } from './scripted-engine.ts'
import { until } from './stub-engine.ts'

const cleanups: (() => unknown)[] = []
afterEach(async () => {
    for (const clean of cleanups.splice(0).toReversed()) await clean()
})

const write =
    (name: string, text: string): Turn =>
    ({ cwd }) => {
        writeFileSync(join(cwd, name), text)
        return {}
    }

async function world(options: WorldOptions = {}): Promise<World> {
    const w = await makeWorld({
        detectors: [],
        ownerCheckedOut: true,
        ...options,
    })
    cleanups.push(() => w.cleanup())
    return w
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

const change = (w: World, id: string) =>
    changeOf(
        { ...w.env, version: '1' } as unknown as Parameters<typeof changeOf>[0],
        id,
    )

// Someone else sends a change to the place the app is kept.
function elsewhere(w: World, files: Record<string, string>): void {
    const other = makeRepo({ name: 'other' })
    cleanups.push(() => other.cleanup())
    other.git('fetch', '-q', w.repo.remotePath as string, 'main')
    other.git('reset', '-q', '--hard', 'FETCH_HEAD')
    other.commit('feat: from elsewhere', files)
    other.git('push', '-q', w.repo.remotePath as string, 'HEAD:main')
}

function dropRemote(w: World): void {
    w.repo.git('remote', 'remove', 'origin')
}

test('an accepted request reaches the remote, and undo takes it back', async () => {
    const w = await world()
    const before = w.owner()
    const id = await build(w, 'Add a page', write('page.html', 'new\n'))
    expect((await decide(w, id, 'approve')).status).toBe('done')
    expect(w.online('page.html')).toBe('new')
    expect(w.owner()).toBe(before)
    expect(await change(w, id)).toMatchObject({
        state: 'online',
        canUndo: true,
        delivery: {
            state: 'sent',
            sentence: 'It is in the version of your app kept online.',
        },
    })
    expect((await decide(w, id, 'undo')).status).toBe('done')
    expect(() => w.online('page.html')).toThrow()
    expect(w.owner()).toBe(before)
    expect(await change(w, id)).toMatchObject({
        state: 'undone',
        delivery: {
            sentence: 'Undone in the version kept online.',
            note: null,
        },
    })
})

test("an app added by its address gets the change there, and the tool's copy follows", async () => {
    const w = await world()
    const added = await addCopy(
        w.db,
        w.ctx,
        w.env.home,
        w.repo.remotePath as string,
    )
    w.app = setFocus(w.db, w.ctx, added.app, 'build')
    const id = await build(w, 'Add a page', write('page.html', 'new\n'))
    const copied = join(w.app.path, 'page.html')
    expect((await decide(w, id, 'approve')).status).toBe('done')
    expect(w.online('page.html')).toBe('new')
    expect(existsSync(copied)).toBe(true)
    expect((await change(w, id)).delivery).toMatchObject({
        state: 'sent',
        note: null,
    })
    expect((await decide(w, id, 'undo')).status).toBe('done')
    expect(() => w.online('page.html')).toThrow()
    expect(existsSync(copied)).toBe(false)
})

test('a change is checked again with what came online meanwhile', async () => {
    const w = await world()
    const id = await build(w, 'Add a page', write('page.html', 'new\n'))
    elsewhere(w, { 'other.html': 'theirs\n' })
    expect((await decide(w, id, 'approve')).status).toBe('done')
    expect(w.online('page.html')).toBe('new')
    expect(w.online('other.html')).toBe('theirs')
})

const redone = 'Your app changed at the same place since, so it'

test('two changes to the same line both go online, the second redone', async () => {
    const w = await world()
    const first = await build(w, 'One title', write('README.md', '# one\n'))
    const second = await build(w, 'Two title', write('README.md', '# two\n'))
    expect((await decide(w, first, 'approve')).status).toBe('done')
    await decide(w, second, 'approve')
    expect(await change(w, second)).toMatchObject({
        state: 'planned',
        why: `${redone} is being done again.`,
        failure: null,
    })
    expect((await processIntent(w.env, second)).attempt).toBe('proposed')
    expect(await change(w, second)).toMatchObject({
        state: 'ready',
        why: `${redone} was done again.`,
        failure: null,
    })
    const { why } = await change(w, first)
    expect((await decide(w, second, 'approve')).status).toBe('done')
    expect(w.online('README.md')).toBe('# two')
    expect((await change(w, second)).why).toBe(why)
})

test('with full freedom the redone change goes online by itself', async () => {
    const w = await world()
    const id = await build(w, 'New title', write('README.md', '# mine\n'))
    w.app = setFreedom(w.db, w.ctx, w.app, 'everything')
    elsewhere(w, { 'README.md': '# theirs\n' })
    await decide(w, id, 'approve')
    expect(w.online('README.md')).toBe('# theirs')
    expect((await processIntent(w.env, id)).attempt).toBe('merged')
    expect(w.online('README.md')).toBe('# mine')
    expect((await change(w, id)).state).toBe('online')
})

test('a place that keeps changing stops the redoing, with nothing left to put online', async () => {
    const w = await world()
    w.app = setFreedom(w.db, w.ctx, w.app, 'everything')
    let theirs = 0
    w.env.engine = scriptedEngine(({ cwd }) => {
        writeFileSync(join(cwd, 'README.md'), '# mine\n')
        elsewhere(w, { 'README.md': `# theirs ${++theirs}\n` })
        return {}
    })
    const id = createRequest(w.db, w.app.id, 'New title', w.clock.at)
    await attemptFix(w.env, id)
    for (let redo = 0; redo < 2; redo++) {
        expect((await change(w, id)).state).toBe('planned')
        await processIntent(w.env, id)
    }
    expect(theirs).toBe(3)
    expect(await change(w, id)).toMatchObject({
        state: 'failed',
        failure: { sentence: ENDINGS.keepsMoving.failure },
    })
})

test('a change that breaks the checks beside what came online is redone, not put online', async () => {
    const w = await world()
    const id = await build(w, 'Add a page', write('page.html', 'new\n'))
    elsewhere(w, {
        'test.sh':
            '[ -f page.html ] && exit 1\nn=$(cat tests/passing.txt)\necho " $n pass"\n',
    })
    await decide(w, id, 'approve')
    expect(() => w.online('page.html')).toThrow()
    expect(await change(w, id)).toMatchObject({
        state: 'planned',
        failure: null,
    })
})

test('a change the app already has is shown as online, with nothing to press', async () => {
    const w = await world()
    const id = await build(w, 'Add a page', write('page.html', 'new\n'))
    elsewhere(w, { 'page.html': 'new\n' })
    await decide(w, id, 'approve')
    expect(await change(w, id)).toMatchObject({
        state: 'online',
        why: ENDINGS.already.failure,
        canUndo: false,
        failure: null,
    })
})

test('online, a clash is redone and a refusal keeps a button that can work', async () => {
    const w = await world()
    w.withRemote()
    fakeGithub(w)
    const id = await build(w, 'New title', write('README.md', '# mine\n'))
    const github = w.gh.handler
    const refuse = (error: string): void => {
        w.gh.handler = (call) =>
            call.args[1] === 'merge' ? fail(error) : github(call)
    }
    refuse('the base branch policy prohibits the merge')
    await decide(w, id, 'approve')
    expect(await change(w, id)).toMatchObject({
        state: 'ready',
        failure: { sentence: ENDINGS.needsApproval.failure },
    })
    refuse('the merge commit cannot be cleanly created')
    await decide(w, id, 'approve')
    expect(await change(w, id)).toMatchObject({
        state: 'planned',
        failure: null,
    })
    expect((await processIntent(w.env, id)).attempt).toBe('proposed')
})

test('red online checks: redone, or said first when the app fails them already', async () => {
    const w = await world()
    w.withRemote()
    const red = JSON.stringify([{ name: 'build', bucket: 'fail' }])
    const workflow = { '.github/workflows/ci.yml': 'on: push\njobs: {}\n' }
    elsewhere(w, workflow)
    fakeGithub(w, { checks: red })
    const own = await build(w, 'Add a page', write('page.html', 'new\n'))
    await decide(w, own, 'approve')
    expect(await change(w, own)).toMatchObject({
        state: 'planned',
        why: 'The checks that run online did not pass, so it is being done again.',
    })

    fakeGithub(w, {
        checks: red,
        ci: JSON.stringify([
            { conclusion: 'failure', status: 'completed', workflowName: 'ci' },
        ]),
    })
    const id = await build(w, 'Another', write('two.html', '2\n'))
    expect(await change(w, id)).toMatchObject({
        state: 'ready',
        why: ALREADY_RED,
    })
    await decide(w, id, 'approve')
    expect((await change(w, id)).state).toBe('online')
})

test('a remote that does not answer or refuses is a plain failure', async () => {
    const w = await world()
    const id = await build(w, 'Add a page', write('page.html', 'new\n'))
    const hook = join(w.repo.remotePath as string, 'hooks/pre-receive')
    writeFileSync(hook, '#!/bin/sh\necho "no thanks" >&2\nexit 1\n', {
        mode: 0o755,
    })
    await decide(w, id, 'approve')
    expect(getChange(w.db, id).failure).toBe(ENDINGS.refused.failure)
    rmSync(hook)
    w.repo.git('remote', 'set-url', 'origin', join(w.home.path, 'gone.git'))
    const next = createRequest(w.db, w.app.id, 'Another', w.clock.at)
    expect((await attemptFix(w.env, next)).status).toBe('parked')
    expect(getChange(w.db, next).failure).toBeNull()
})

test('with no remote, changes are saved beside the checkout and build on each other', async () => {
    const w = await world()
    dropRemote(w)
    const head = w.repo.git('rev-parse', 'HEAD')
    const first = await build(w, 'One', write('one.html', '1\n'))
    await decide(w, first, 'approve')
    expect(await change(w, first)).toMatchObject({
        state: 'online',
        delivery: {
            state: 'saved',
            sentence: 'Saved on this computer.',
            note: "It is kept beside the folder on this computer: bring it there from the app's page.",
        },
    })
    w.repo.commit('feat: mine', { 'mine.html': 'mine\n' })
    const second = await build(w, 'Two', write('two.html', '2\n'))
    await decide(w, second, 'approve')
    const saved = w.repo.git('ls-tree', '--name-only', 'maintain/saved')
    for (const name of ['one.html', 'two.html', 'mine.html'])
        expect(saved).toContain(name)
    expect(w.repo.git('rev-parse', 'HEAD~1')).toBe(head)
    expect(existsSync(join(w.repo.path, 'one.html'))).toBe(false)
    await decide(w, first, 'undo')
    expect(
        w.repo.git('ls-tree', '--name-only', 'maintain/saved'),
    ).not.toContain('one.html')
    w.repo.git('merge', '-q', '--no-edit', 'maintain/saved')
    await followDeliveries(w.env)
    expect((await change(w, second)).delivery?.note).toBeNull()
})

test('what the AI could not do says what stood in the way, only in plain words', async () => {
    const w = await world()
    const refuse = async (summary: string) => {
        w.env.engine = scriptedEngine(
            () => ({ status: 'cannot_fix', summary }) as never,
        )
        const id = createRequest(w.db, w.app.id, summary, w.clock.at)
        await attemptFix(w.env, id)
        return (await change(w, id)).failure?.sentence
    }
    expect(await refuse('The app has no list of prices to change')).toBe(
        'The AI looked and did not do it. It says: “The app has no list of prices to change.” Nothing was changed.',
    )
    expect(await refuse('src/lib/prices.ts is missing')).toBe(
        ENDINGS.impossible.failure,
    )
})

test('undo works after later changes, or says why not', async () => {
    const w = await world()
    const first = await build(w, 'One', write('one.html', '1\n'))
    await decide(w, first, 'approve')
    const second = await build(w, 'Two', write('two.html', '2\n'))
    await decide(w, second, 'approve')
    const third = await build(w, 'Two again', write('two.html', '3\n'))
    await decide(w, third, 'approve')
    await decide(w, first, 'undo')
    expect(changeState(w.db, getFinding(w.db, first)!)).toBe('undone')
    expect(w.online('two.html')).toBe('3')
    await decide(w, second, 'undo')
    expect(getChange(w.db, second).failure).toBe(ENDINGS.undoClash.failure)
    expect(await change(w, second)).toMatchObject({
        state: 'online',
        canUndo: false,
        ifItGoesWrong: '',
    })
    elsewhere(w, {
        'test.sh': `grep -q 3 two.html || exit 1\n${w.online('test.sh')}\n`,
    })
    await decide(w, third, 'undo')
    expect(getChange(w.db, third).failure).toBe(ENDINGS.undoBreaks.failure)
    expect(w.online('two.html')).toBe('3')
})

test('a site that answers keeps the reason an undone change carries', async () => {
    const w = await world()
    const site = Bun.serve({
        port: 0,
        hostname: '127.0.0.1',
        fetch: () => new Response('hi'),
    })
    cleanups.push(() => site.stop(true))
    typeUrl(w.db, w.app, `http://localhost:${site.port}/`)
    const id = await build(w, 'Add a page', write('page.html', 'new\n'))
    await decide(w, id, 'approve')
    patchChange(w.db, id, { failure: 'why', failureNext: 'what now' })
    w.clock.at = new Date(w.clock.at.getTime() + 3 * 60_000)
    await followDeliveries(w.env)
    expect(getChange(w.db, id)).toMatchObject({
        delivery: 'live',
        failure: 'why',
        failureNext: 'what now',
    })
})

test('a sent change is followed until the site answers, or fails plainly', async () => {
    const w = await world()
    let up = true
    const site = Bun.serve({
        port: 0,
        hostname: '127.0.0.1',
        fetch: () => new Response('hi', { status: up ? 200 : 502 }),
    })
    cleanups.push(() => site.stop(true))
    typeUrl(w.db, w.app, `http://localhost:${site.port}/`)
    const id = await build(w, 'Add a page', write('page.html', 'new\n'))
    await decide(w, id, 'approve')
    const later = async (minutes: number): Promise<string | undefined> => {
        w.clock.at = new Date(w.clock.at.getTime() + minutes * 60_000)
        await processQueue(w.ctx, w.env)
        return (await change(w, id)).delivery?.state
    }
    expect(await later(1)).toBe('sent')
    up = false
    expect(await later(5)).toBe('sent')
    expect(await later(30)).toBe('failed')
    expect((await change(w, id)).failure?.sentence).toBe(
        'It was sent, but your site does not answer.',
    )
    up = true
    expect(await later(1)).toBe('live')
    expect(await change(w, id)).toMatchObject({
        failure: null,
        delivery: { sentence: 'It is online, and your site answers.' },
    })
})

test('a bigger jump waits for the owner under small, and smaller ones go alone', async () => {
    for (const [cls, status] of [
        ['major', 'proposed'],
        ['minor', 'merged'],
        ['patch', 'merged'],
    ] as const) {
        const w = await world({
            detectors: [staleVersion(undefined, undefined, cls)],
        })
        setFreedom(w.db, w.ctx, listApps(w.db)[0]!, 'small')
        await w.scanAll()
        const id = w.findingId()
        expect((await attemptFix(w.env, id)).status).toBe(status)
        if (cls !== 'major') continue
        expect((await change(w, id)).why).toBe(BIG_JUMP)
        await decide(w, id, 'approve')
        expect((await change(w, id)).why).not.toBe(BIG_JUMP)
    }
})

test('an approval cut by a stop is still held at the next start, and finishes', async () => {
    const hold = join((await world()).home.path, 'hold')
    const w = await world({
        files: {
            'test.sh': `touch ${hold}.seen\nwhile [ -f ${hold} ]; do sleep 0.05; done\n[ -f VERSION ] || exit 1\necho " 3 pass"\n`,
        },
    })
    const id = await build(w, 'Add a page', write('page.html', 'new\n'))
    elsewhere(w, { 'other.html': 'theirs\n' })
    writeFileSync(hold, '')
    rmSync(`${hold}.seen`)
    const start = () => {
        const controller = new AbortController()
        const { sandbox, allowUnsandboxed, sleep, engine, ...env } = w.env
        const runner = startRunner({
            env: {
                ...env,
                load: () => ({ load1: 0, cpus: 1 }),
                fix: { sandbox, allowUnsandboxed, sleep, engine },
            },
            signal: controller.signal,
            intervalMs: 20,
            pollMs: 5,
            log: () => {},
        })
        const stop = async (): Promise<void> => {
            controller.abort()
            await runner.stopped
        }
        cleanups.push(stop)
        return stop
    }
    setIntent(w.db, id, 'approve', { actor: 'user', now: w.clock.at })
    const stop = start()
    await until('the checks started', () => existsSync(`${hold}.seen`))
    await stop()
    expect(await change(w, id)).toMatchObject({
        state: 'going-online',
        failure: null,
    })
    rmSync(hold)
    start()
    await until(
        'it is online',
        async () => (await change(w, id)).state === 'online',
    )
    expect(w.online('page.html')).toBe('new')
    expect((await change(w, id)).failure).toBeNull()
})

test('every way a change can end is said in plain words, with something to do', () => {
    for (const ending of [
        ...Object.values(ENDINGS),
        missingProgram('cargo'),
    ] as { failure: string; failureNext?: string }[]) {
        expect(isPlain(ending.failure)).toBe(true)
        expect(isPlain(ending.failureNext ?? '')).toBe(true)
    }
})
