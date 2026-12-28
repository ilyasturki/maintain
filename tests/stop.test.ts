import { afterEach, expect, test } from 'bun:test'
import {
    chmodSync,
    existsSync,
    mkdirSync,
    mkdtempSync,
    rmSync,
    writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import type { Change } from '../src/api/product.ts'
import { startServer } from '../src/api/server.ts'
import { createRequest, getChange } from '../src/core/changes.ts'
import { runEventsAfter } from '../src/core/live.ts'
import { getFinding } from '../src/core/finding.ts'
import { startRunner } from '../src/daemon/runner.ts'
import { attemptFix } from '../src/fix/index.ts'
import {
    type World,
    branches,
    fakeGithub,
    makeWorld,
    staleVersion,
} from './fixkit.ts'
import { git, holdDaemon, makeRepo } from './kit.ts'
import { scriptedEngine } from './scripted-engine.ts'
import { stubEngine, until } from './stub-engine.ts'

const cleanups: (() => unknown)[] = []
afterEach(async () => {
    for (const clean of cleanups.splice(0).toReversed()) await clean()
})

// With a detector, the running program updates VERSION by itself.
async function world({
    detectors = [] as World['detectors'],
    github = true,
    files = {} as Record<string, string>,
} = {}): Promise<World> {
    const w = await makeWorld({
        detectors,
        ownerCheckedOut: true,
        remote: github,
        // Without a workflow nobody waits for GitHub's checks.
        files: {
            '.github/workflows/ci.yml': 'on: pull_request\n',
            '.gitignore': 'node_modules\n',
            ...files,
        },
    })
    cleanups.push(() => w.cleanup())
    mkdirSync(join(w.env.configDir, 'maintain'), { recursive: true })
    for (const dir of [w.env.configDir, join(w.env.configDir, 'maintain')])
        writeFileSync(
            join(dir, 'config.toml'),
            '[fix]\nallowUnsandboxed = true\n',
        )
    return w
}

const remote = (w: World): string => w.repo.remotePath as string

function api(base: string, headers: Record<string, string>) {
    return {
        async change(id: string): Promise<Change> {
            const response = await fetch(`${base}/api/changes/${id}`, {
                headers,
            })
            return (await response.json()) as Change
        },
        async send(id: string, action: string) {
            const { made } = action === 'online' ? await this.change(id) : {}
            const response = await fetch(
                `${base}/api/changes/${id}/${action}`,
                {
                    method: 'POST',
                    headers,
                    body: JSON.stringify({ made: made ?? undefined }),
                },
            )
            const body = (await response.json()) as { error?: string }
            return { status: response.status, error: body.error }
        },
    }
}

// The server as `maintain start` runs it, with or without the program working behind it.
function serve(w: World, working: boolean) {
    let runner: ReturnType<typeof startRunner> | undefined
    if (working) {
        holdDaemon(w.env.home)
        const controller = new AbortController()
        const { sandbox, allowUnsandboxed, sleep, engine, ...env } = w.env
        const started = startRunner({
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
        runner = started
        cleanups.push(async () => {
            controller.abort()
            await started.stopped
        })
    }
    const server = startServer({
        env: {
            db: w.db,
            ctx: w.ctx,
            configDir: w.env.configDir,
            home: w.env.home,
            version: '1',
            engine: stubEngine(),
            detectors: w.detectors,
            runner:
                working ?
                    { nudge: (id) => runner?.nudge(id), working: () => [] }
                :   null,
        },
        port: 0,
        host: '127.0.0.1',
        uiDir: null,
        token: null,
    })
    cleanups.push(() => server.stop(true))
    const base = `http://127.0.0.1:${server.port}`
    return api(base, { 'x-maintain': '1', origin: base })
}

// GitHub takes its time over one command until told to answer.
function hold(w: World, command: string) {
    const answer = w.gh.handler
    const gate = Promise.withResolvers<void>()
    let reached = false
    w.gh.handler = async (call) => {
        if (call.args[1] === command) {
            reached = true
            await gate.promise
        }
        return answer(call)
    }
    cleanups.push(() => gate.resolve())
    return { reached: () => reached, release: () => gate.resolve() }
}

const asked = (w: World, command: string): boolean =>
    w.gh.calls.some((call) => call.args[1] === command)

async function proposed(w: World, github = true): Promise<string> {
    w.env.engine = scriptedEngine(({ cwd }) => {
        writeFileSync(join(cwd, 'page.html'), 'new\n')
        return {}
    })
    const id = createRequest(w.db, w.app.id, 'Add a page', w.clock.at)
    expect((await attemptFix(w.env, id)).status).toBe('proposed')
    expect(branches(remote(w))).toHaveLength(github ? 1 : 0)
    return id
}

async function takenDown(w: World, s: ReturnType<typeof api>, id: string) {
    await until(
        'what was proposed is gone',
        async () =>
            (await s.change(id)).state === 'refused'
            // The work has put it away, not only been asked to.
            && ['open', 'dismissed'].includes(getFinding(w.db, id)?.state ?? '')
            && getFinding(w.db, id)?.intent === null,
    )
    expect(branches(remote(w))).toEqual([])
    expect(await s.change(id)).toMatchObject({
        canStop: false,
        stopping: false,
        failure: null,
    })
    expect(asked(w, 'close')).toBe(true)
    expect(asked(w, 'merge')).toBe(false)
}

for (const working of [true, false]) {
    const who = working ? 'the running program' : 'the page alone'
    test(`a stop before the change is sent keeps it off the app, sent by ${who}`, async () => {
        const w = await world()
        fakeGithub(w)
        const id = await proposed(w)
        const before = git(remote(w), 'rev-parse', 'main')
        const checks = hold(w, 'checks')
        const s = serve(w, working)
        const approved = s.send(id, 'online')
        await until('the checks are asked for', checks.reached)
        expect(await s.change(id)).toMatchObject({
            state: 'going-online',
            canStop: true,
        })
        const stopped = s.send(id, 'stop')
        await until(
            'the stop is taken',
            async () => (await s.change(id)).state === 'refused',
        )
        const again = s.send(id, 'stop')
        checks.release()
        expect((await stopped).status).toBe(200)
        expect((await again).status).toBe(200)
        expect((await approved).status).toBe(200)
        await takenDown(w, s, id)
        expect(git(remote(w), 'rev-parse', 'main')).toBe(before)
    })
}

test('once it is being sent it cannot be stopped, and once online it says so', async () => {
    const w = await world()
    fakeGithub(w)
    const id = await proposed(w)
    const merge = hold(w, 'merge')
    const s = serve(w, true)
    expect((await s.send(id, 'online')).status).toBe(200)
    await until('it is being sent', merge.reached)
    expect(await s.change(id)).toMatchObject({
        state: 'going-online',
        canStop: false,
        stopping: false,
    })
    for (const action of ['stop', 'refuse'])
        expect(await s.send(id, action)).toEqual({
            status: 409,
            error: 'It is being sent online, or is there already. It is too late to stop it',
        })
    merge.release()
    await until(
        'it is online',
        async () => (await s.change(id)).state === 'online',
    )
    expect(git(remote(w), 'show', 'main:page.html')).toBe('new')
    expect(await s.change(id)).toMatchObject({ canStop: false })
    expect(await s.send(id, 'stop')).toEqual({
        status: 409,
        error: 'It is online already. Undo it instead',
    })
})

test('a send turned away because the app moved can be stopped again', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'maintain-stop-'))
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
    const [checking, turnedAway, go] = ['checking', 'away', 'go'].map((name) =>
        join(dir, name),
    ) as [string, string, string]
    const slow = join(dir, 'slow')
    const w = await world({
        github: false,
        files: {
            'test.sh': `if [ -f ${slow} ]; then touch ${checking}; while [ -f ${slow} ]; do sleep 0.05; done; fi\necho " 3 pass"\n`,
        },
    })
    const id = await proposed(w, false)
    // It turns the first send away, once the app has moved.
    writeFileSync(
        join(remote(w), 'hooks/pre-receive'),
        `#!/bin/sh
[ -f ${turnedAway} ] && exit 0
touch ${turnedAway}
while [ ! -f ${go} ]; do sleep 0.05; done
echo 'fetch first' >&2
exit 1
`,
        { mode: 0o755 },
    )
    const s = serve(w, true)
    expect((await s.send(id, 'online')).status).toBe(200)
    await until('it is being sent', () => existsSync(turnedAway))
    expect(await s.change(id)).toMatchObject({ canStop: false })
    const other = makeRepo({ name: 'other' })
    cleanups.push(() => other.cleanup())
    other.git('fetch', '-q', remote(w), 'main')
    other.git('reset', '-q', '--hard', 'FETCH_HEAD')
    other.commit('feat: from elsewhere', { 'other.html': 'theirs\n' })
    other.git('push', '-q', remote(w), 'HEAD:main')
    const moved = git(remote(w), 'rev-parse', 'main')
    writeFileSync(slow, '')
    writeFileSync(go, '')
    await until('it is checked again', () => existsSync(checking))
    expect(await s.change(id)).toMatchObject({
        state: 'going-online',
        canStop: true,
    })
    const told = runEventsAfter(w.db, 0, id)
        .filter((event) => event.kind === 'state')
        .map((event) => event.sentence)
    expect(told.slice(told.indexOf('Sending it online') + 1)).not.toEqual([])
    expect((await s.send(id, 'stop')).status).toBe(200)
    rmSync(slow)
    await until(
        'it is refused',
        async () => (await s.change(id)).state === 'refused',
    )
    expect(git(remote(w), 'rev-parse', 'main')).toBe(moved)
})

test('after the place online turns a change away, a no is still taken', async () => {
    const w = await world({ github: false })
    const id = await proposed(w, false)
    writeFileSync(
        join(remote(w), 'hooks/pre-receive'),
        '#!/bin/sh\necho "no thanks" >&2\nexit 1\n',
        { mode: 0o755 },
    )
    const s = serve(w, true)
    expect((await s.send(id, 'online')).status).toBe(200)
    await until(
        'it is turned away',
        async () =>
            (await s.change(id)).state === 'ready'
            && getChange(w.db, id).failure !== null
            && getFinding(w.db, id)?.intent === null,
    )
    expect((await s.send(id, 'refuse')).status).toBe(200)
    await until(
        'it is refused',
        async () => (await s.change(id)).state === 'refused',
    )
})

test('a stop while an update is being made takes down what was already on GitHub', async () => {
    const w = await world({ detectors: [staleVersion()] })
    fakeGithub(w)
    await w.scanAll()
    const id = w.findingId()
    const before = git(remote(w), 'rev-parse', 'main')
    const checks = hold(w, 'checks')
    const s = serve(w, true)
    await until('the checks are asked for', checks.reached)
    expect(branches(remote(w))).toHaveLength(1)
    expect(await s.change(id)).toMatchObject({ canStop: true, stopping: false })
    expect((await s.send(id, 'stop')).status).toBe(200)
    checks.release()
    await takenDown(w, s, id)
    expect(git(remote(w), 'rev-parse', 'main')).toBe(before)
})

// A GitHub the program reaches as `gh`, whose checks do not answer while `hold` is there.
function ghProgram(w: World): { bin: string; said: (name: string) => boolean } {
    const bin = join(w.home.path, 'gh')
    mkdirSync(bin)
    writeFileSync(join(bin, 'hold'), '')
    writeFileSync(
        join(bin, 'gh'),
        `#!/bin/sh
d='${bin}'
case "$1 $2" in
"run list") echo '[]' ;;
"pr create")
    while [ "$1" != --head ]; do shift; done
    echo "$2" > "$d/head"
    echo https://github.com/TEST/app/pull/1 ;;
"pr checks")
    touch "$d/checking"
    while [ -f "$d/hold" ]; do sleep 0.05; done
    echo '[{"bucket":"pass","state":"SUCCESS"}]' ;;
"pr close")
    touch "$d/close"
    git -C '${remote(w)}' update-ref -d "refs/heads/$(cat "$d/head")" ;;
"pr merge") touch "$d/merge"; exit 1 ;;
"pr view") echo '{"mergeCommit":null,"state":"OPEN"}' ;;
*) exit 1 ;;
esac
`,
    )
    chmodSync(join(bin, 'gh'), 0o755)
    return { bin, said: (name) => existsSync(join(bin, name)) }
}

test('a program killed just after a stop still ends stopped at its next start', async () => {
    // Its own name, or the program's scan would find nothing and close it.
    const w = await world({
        detectors: [{ ...staleVersion(), id: 'test/version' }],
    })
    await w.scanAll()
    const id = w.findingId('test/version')
    const before = git(remote(w), 'rev-parse', 'main')
    const gh = ghProgram(w)
    const start = async () => {
        const child = Bun.spawn(
            [
                process.execPath,
                resolve(import.meta.dirname, '../src/cli.ts'),
                'start',
                '--live',
                '--no-open',
                '--port',
                '0',
            ],
            {
                env: {
                    ...process.env,
                    ...w.home.env,
                    PATH: `${gh.bin}:${process.env.PATH}`,
                    MAINTAIN_CLAUDE_BIN: w.stub.bin,
                    MAINTAIN_TOKEN: 'TEST-token',
                },
                stdout: 'pipe',
                stderr: 'ignore',
            },
        )
        cleanups.push(() => {
            child.kill('SIGKILL')
            return child.exited
        })
        let printed = ''
        for await (const chunk of child.stdout) {
            printed += new TextDecoder().decode(chunk)
            const url = /Open (http:\/\/[^/\s]+)/.exec(printed)?.[1]
            if (url)
                return {
                    child,
                    s: api(url, { authorization: 'Bearer TEST-token' }),
                }
        }
        throw new Error(printed)
    }

    const first = await start()
    await until('the checks are asked for', () => gh.said('checking'))
    expect(branches(remote(w))).toHaveLength(1)
    // Frozen, it cannot act on the stop before it is killed.
    first.child.kill('SIGSTOP')
    const beside = serve(w, false)
    expect((await beside.send(id, 'stop')).status).toBe(200)
    first.child.kill('SIGKILL')
    await first.child.exited
    rmSync(join(gh.bin, 'hold'))

    const second = await start()
    await until(
        'what was proposed is gone',
        async () =>
            (await second.s.change(id)).state === 'refused'
            && branches(remote(w)).length === 0,
    )
    expect(await second.s.change(id)).toMatchObject({
        canStop: false,
        stopping: false,
        failure: null,
    })
    expect(gh.said('close')).toBe(true)
    expect(gh.said('merge')).toBe(false)
    expect(git(remote(w), 'rev-parse', 'main')).toBe(before)
}, 60_000)
