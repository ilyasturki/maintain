import { afterEach, expect, test } from 'bun:test'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { listAttempts } from '../src/core/attempts.ts'
import { changeOf } from '../src/api/change.ts'
import { homeOf, projectOf } from '../src/api/home.ts'
import { createRequest, getChange, patchChange } from '../src/core/changes.ts'
import { checksId } from '../src/core/checks.ts'
import { daemonLockPath } from '../src/daemon/lock.ts'
import { acquireLock } from '../src/fix/lock.ts'
import { recordEvent } from '../src/core/events.ts'
import { getFinding, setIntent, transition } from '../src/core/finding.ts'
import { keepNoticed } from '../src/core/noticed.ts'
import { restoreRepairs } from '../src/core/past.ts'
import { setMeta } from '../src/core/meta.ts'
import type { Recipe } from '../src/core/recipe.ts'
import { setFocus, setFreedom } from '../src/core/registry.ts'
import { ENDINGS } from '../src/fix/endings.ts'
import { attemptFix, processQueue, watchMerged } from '../src/fix/index.ts'
import { git } from './kit.ts'
import {
    type World,
    makeWorld,
    noLicense,
    proofNames,
    staleVersion,
} from './fixkit.ts'
import { type Turn, scriptedEngine } from './scripted-engine.ts'

let world: World | null = null
afterEach(() => {
    world?.cleanup()
    world = null
})

const UPDATE = 'cp latest.txt VERSION'
const write = (cwd: string, name: string, text: string): void =>
    writeFileSync(join(cwd, name), text)
const lines = (n: number, file: string): string =>
    `seq ${n} > ${file} && ${UPDATE}`

async function updating(
    script: string,
    allowedPaths: string[],
    turns: Turn[] = [],
    files: Record<string, string> = {},
    kind = 'patch',
) {
    const recipe: Recipe = {
        commands: [['sh', '-c', script]],
        allowedPaths: ['VERSION', ...allowedPaths],
    }
    const w = (world = await makeWorld({
        detectors: [staleVersion(recipe, 'deterministic', kind), noLicense],
        files,
    }))
    const engine = scriptedEngine(...turns)
    if (turns.length > 0) w.env.engine = engine
    await w.scanAll()
    return { w, id: w.findingId(), engine }
}

for (const lock of [
    'package-lock.json',
    'composer.lock',
    'Gemfile.lock',
    'web/Podfile.lock',
])
    test(`a large ${lock} does not stop an update`, async () => {
        const { w, id } = await updating(
            `mkdir -p web && ${lines(3000, lock)}`,
            [lock],
        )
        const result = await attemptFix(w.env, id)
        expect(result.status).toBe('merged')
        expect(
            proofNames(w.db, id).find((p) => p.name === 'gate:size')?.ok,
        ).toBe(true)
    })

test('a change stopped for its size says so, once, and is not tried again', async () => {
    const { w, id } = await updating(lines(3000, 'notes.md'), ['notes.md'])
    expect((await attemptFix(w.env, id)).status).toBe('failed_gate')
    expect(getChange(w.db, id).failure).toBe(
        'The change was much larger than expected, so nothing was changed.',
    )
    expect(getFinding(w.db, id)?.state).toBe('gave_up')
})

const NEEDS_NEW_CODE = {
    'test.sh':
        '#!/bin/sh\n[ "$(cat VERSION)" = 1.0.0 ] || grep -q new app.js || { echo "app.js uses the old way"; exit 1; }\necho " 3 pass"\n',
    'app.js': 'old()\n',
}

test("a major update the app's own code must follow edits that code", async () => {
    const { w, id, engine } = await updating(
        UPDATE,
        [],
        [
            ({ cwd }) => {
                write(cwd, 'app.js', 'new()\n')
                write(cwd, 'VERSION', '1.0.1\n')
                return {}
            },
        ],
        NEEDS_NEW_CODE,
        'major',
    )
    const result = await attemptFix(w.env, id)
    expect(result.status).toBe('proposed')
    expect(engine.runs[0]?.prompt).toContain('app.js uses the old way')
    expect(engine.runs[0]?.prompt).toContain('svelte')
    const branch = listAttempts(w.db, id)[0]?.branch
    expect(w.repo.git('-C', w.kept(), 'show', `${branch}:app.js`)).toBe('new()')
})

test('an update that cannot be installed is handed to the AI with what went wrong', async () => {
    const { w, id, engine } = await updating(
        'echo "ERESOLVE could not resolve" && exit 1',
        [],
        [
            ({ cwd }) => {
                write(cwd, 'VERSION', '1.0.1\n')
                return {}
            },
        ],
    )
    expect((await attemptFix(w.env, id)).status).toBe('merged')
    expect(engine.runs[0]?.prompt).toContain('ERESOLVE could not resolve')
})

test('an AI that says it cannot is not sent to try the same again', async () => {
    const { w, id } = await updating(
        'exit 1',
        [],
        [() => ({ status: 'cannot_fix', summary: 'no way' })],
    )
    expect((await attemptFix(w.env, id)).status).toBe('agent_failed')
    expect(getFinding(w.db, id)?.state).toBe('gave_up')
})

test('without the AI a failed update waits for it, and the next try starts from what went wrong', async () => {
    const { w, id, engine } = await updating(
        'echo "ERESOLVE could not resolve" && exit 1',
        [],
        [
            ({ cwd }) => {
                write(cwd, 'VERSION', '1.0.1\n')
                return {}
            },
        ],
    )
    setMeta(w.db, 'fix_parked_until', '2026-06-01T10:30:00.000Z')
    expect((await attemptFix(w.env, id)).status).toBe('failed_gate')
    expect(getFinding(w.db, id)?.state).toBe('open')
    expect(engine.runs).toHaveLength(0)
    w.clock.at = new Date(w.clock.at.getTime() + 2 * 3_600_000)
    expect((await attemptFix(w.env, id)).status).toBe('merged')
    expect(engine.runs[0]?.prompt).toContain('the last try failed')
})

test('an update given up is tried again once a newer version changes its plan', async () => {
    const { w, id } = await updating(lines(3000, 'notes.md'), ['notes.md'])
    await attemptFix(w.env, id)
    await w.scanAll()
    expect(getFinding(w.db, id)?.state).toBe('gave_up')
    w.detectors[0] = staleVersion()
    await w.scanAll()
    expect(getFinding(w.db, id)).toMatchObject({ state: 'open', attempts: 0 })
    expect(getChange(w.db, id).failure).toBeNull()
})

const BROKEN = {
    'add.js': 'export const add = (a, b) => a - b\n',
    'add.test.js':
        "import { expect, test } from 'bun:test'\nimport { add } from './add.js'\ntest('adds', () => { expect(add(1, 2)).toBe(3) })\n",
    'package.json': '{"name":"shop","scripts":{"test":"bun test"}}',
    'test.sh':
        '#!/bin/sh\ngrep -q "a + b" add.js || { echo "(fail) adds"; echo " 2 pass"; echo " 1 fail"; exit 1; }\necho " 3 pass"\n',
}
const mend: Turn = ({ cwd }) => {
    write(cwd, 'add.js', 'export const add = (a, b) => a + b\n')
    return {}
}

async function broken(...turns: Turn[]) {
    const made = await updating(UPDATE, [], turns, BROKEN)
    made.w.app = setFocus(made.w.db, made.w.ctx, made.w.app, 'maintain')
    made.w.app = setFreedom(made.w.db, made.w.ctx, made.w.app, 'everything')
    return made
}
const api = (w: World) =>
    ({ ...w.env, version: '1' }) as unknown as Parameters<typeof homeOf>[0]
// Someone else sends their work online, from a copy of their own.
function byHand(w: World, name: string, text: string): void {
    const copy = join(w.home.path, `by-hand-${crypto.randomUUID()}`)
    git(w.home.path, 'clone', '-q', w.repo.remotePath as string, copy)
    write(copy, name, text)
    git(copy, 'commit', '-qam', `change ${name}`)
    git(copy, 'push', '-q', 'origin', 'main')
}
const turn = (w: World) =>
    processQueue(w.ctx, { ...w.env, app: w.app.id, max: 1 })

test('failing checks are repaired first, then the rest goes on by itself', async () => {
    const { w, id } = await broken(mend)
    await turn(w)
    const repair = checksId(w.app.id)
    expect(getFinding(w.db, id)).toMatchObject({ state: 'open', attempts: 0 })
    acquireLock(daemonLockPath(w.env.home), w.ctx.now())
    expect((await changeOf(api(w), id)).next).toBe(
        "It starts by itself once the app's own checks pass again.",
    )
    await turn(w)
    expect(getFinding(w.db, repair)?.state).toBe('merged')
    await turn(w)
    expect(getFinding(w.db, id)?.state).toBe('merged')
})

test('a repair of the checks that cannot be done is the one thing that needs the user', async () => {
    const { w } = await broken(() => ({}))
    for (const _ of [1, 2, 3, 4]) await turn(w)
    const { needsYou } = await homeOf(api(w))
    expect(needsYou.map((need) => need.changeId)).toEqual([checksId(w.app.id)])
})

for (const [how, file, text] of [
    [
        'what a test expects',
        'add.test.js',
        BROKEN['add.test.js'].replace('toBe(3)', 'toBe(-1)'),
    ],
    [
        'how they are run',
        'package.json',
        '{"name":"shop","scripts":{"test":"true"}}',
    ],
] as const)
    test(`a repair of the checks may not change ${how}`, async () => {
        const { w } = await broken(({ cwd }) => {
            write(cwd, file, text)
            return mend({ cwd } as never, async () => '')
        })
        await turn(w)
        await turn(w)
        const proofs = proofNames(w.db, checksId(w.app.id))
        expect(proofs.find((p) => p.name === 'gate:test-integrity')?.ok).toBe(
            false,
        )
        expect(getFinding(w.db, checksId(w.app.id))?.state).toBe('gave_up')
    })

test('checks someone repaired let the rest go on', async () => {
    const { w, id } = await broken(() => ({}))
    for (const _ of [1, 2]) await turn(w)
    byHand(w, 'add.js', 'export const add = (a, b) => a + b\n')
    w.clock.at = new Date(w.clock.at.getTime() + 60_000)
    await watchMerged(w.env)
    expect(getFinding(w.db, checksId(w.app.id))?.state).toBe('resolved')
    await turn(w)
    expect(getFinding(w.db, id)?.state).toBe('merged')
})

test('what an earlier version stopped for failing checks goes back in line', async () => {
    const { w, id } = await broken(mend)
    w.db.query("UPDATE findings SET state = 'needs_you', attempts = 1").run()
    patchChange(w.db, id, ENDINGS.alreadyFailing)
    await watchMerged(w.env)
    expect(getFinding(w.db, id)).toMatchObject({ state: 'open', attempts: 0 })
})

for (const [name, text, ok] of [
    ['goes through when nothing got worse', 'hello', true],
    ['is refused when more fails than before', 'worse', false],
] as const)
    test(`a request on an app whose checks fail ${name}`, async () => {
        const { w } = await broken(({ cwd }) => {
            write(cwd, 'page.txt', text)
            return {}
        })
        byHand(
            w,
            'test.sh',
            '#!/bin/sh\necho "(fail) adds"\ngrep -qs worse page.txt && echo "(fail) page"\nexit 1\n',
        )
        const id = createRequest(w.db, w.app.id, 'Say hello', w.ctx.now())
        await turn(w)
        const attempt = listAttempts(w.db, id).at(-1)?.outcome
        expect(attempt).toBe(ok ? 'proposed' : 'failed_gate')
        if (!ok) return
        expect((await changeOf(api(w), id)).why).toBe(
            'The checks of your app already failed without it, and nothing more fails with it.',
        )
        const need = (await homeOf(api(w))).needsYou.find(
            (one) => one.changeId === id,
        )
        expect(need?.checked).toBe(false)
    })

const release = (w: World, version: string): void =>
    byHand(w, 'latest.txt', `${version}\n`)

async function updated(...versions: string[]) {
    const made = await updating(UPDATE, [])
    const { w } = made
    w.app = setFocus(w.db, w.ctx, w.app, 'maintain')
    w.app = setFreedom(w.db, w.ctx, w.app, 'everything')
    await turn(w)
    for (const version of versions) {
        w.clock.at = new Date(w.clock.at.getTime() + 60 * 60_000)
        release(w, version)
        await w.scanAll()
        await turn(w)
    }
    return made
}
const done = async (w: World) =>
    (await projectOf(api(w), w.app.id)).done.filter(
        (change) => change.state === 'online',
    )

test('each update that went online keeps its own line and its own undo', async () => {
    const { w } = await updated('1.0.3', '1.0.4')
    const list = await done(w)
    expect(list).toHaveLength(3)
    expect(list.every((line) => line.canUndo)).toBe(true)
    expect(new Set(list.map((line) => line.at)).size).toBe(3)
    const newest = list[0] as { id: string }
    const older = list[1] as { id: string }
    expect((await changeOf(api(w), older.id)).what).toBeTruthy()
    setIntent(w.db, older.id, 'undo', { actor: 'user', now: w.ctx.now() })
    await turn(w)
    expect((await done(w)).map((line) => line.id)).toContain(newest.id)
})

test('forty updates of the same package give forty lines, old data included', async () => {
    const { w, id } = await updated('1.0.3')
    const merged = w.db.query<{ detail: string }, []>(
        "SELECT detail FROM events WHERE action = 'merged' LIMIT 1",
    )
    expect(merged.get()).not.toBeNull()
    for (let i = 0; i < 38; i++) {
        const at = new Date(w.clock.at.getTime() - (i + 1) * 60 * 60_000)
        const say = (action: string, detail: object, minutes: number) =>
            recordEvent(w.db, {
                ts: new Date(at.getTime() + minutes * 60_000).toISOString(),
                appId: w.app.id,
                findingId: id,
                actor: 'runner',
                action,
                detail: detail as never,
            })
        say(
            'merged_alone',
            { attempt: i + 1, sha: `${i}`.padStart(40, 'a') },
            0,
        )
        say('merged', { attempt: i + 1 }, 0)
        say('reappeared', {}, 5)
    }
    expect(restoreRepairs(w.db)).toBe(38)
    expect(restoreRepairs(w.db)).toBe(0)
    expect(await done(w)).toHaveLength(40)
    await w.scanAll()
    expect(await done(w)).toHaveLength(40)
})

const BUTTON = 'The button to write to us leads to a page that does not exist'

test('something broken seen on the way waits for a yes, once', async () => {
    const said = [
        BUTTON,
        'The button to write to us leads to a page which does not exist.',
        'The total is wrong when the cart is empty',
        'The search box forgets what was typed',
    ]
    const { w, id, engine } = await updating(
        'exit 1',
        [],
        [
            ({ cwd }) => {
                write(cwd, 'VERSION', '1.0.1\n')
                return { noticed: said }
            },
            ({ cwd }) => {
                write(cwd, 'contact.html', '<h1>Write to us</h1>\n')
                return { noticed: [] }
            },
        ],
    )
    w.app = setFocus(w.db, w.ctx, w.app, 'maintain')
    expect((await attemptFix(w.env, id)).status).toBe('merged')
    const seen = async () =>
        (await projectOf(api(w), w.app.id)).needsYou.filter((n) => n.noticed)
    const [first, second, ...more] = await seen()
    expect(more).toEqual([])
    expect(first?.type).toBe('idea')
    expect([first?.what, second?.what].toSorted()).toEqual([
        BUTTON,
        'The total is wrong when the cart is empty',
    ])
    expect(first?.why).toStartWith('Seen while doing “')

    await turn(w)
    expect(engine.runs).toHaveLength(1)
    const button = (await seen()).find((n) => n.what === BUTTON)?.changeId
    patchChange(w.db, button as string, {
        acceptedAt: w.ctx.now().toISOString(),
    })
    await turn(w)
    expect(engine.runs).toHaveLength(2)
    expect(engine.runs[1]?.prompt).toContain('The total is wrong')
    expect(getFinding(w.db, button as string)?.state).toBe('proposed')
})

test('nothing is added when the AI saw nothing, or what the user refused', async () => {
    const { w, id } = await updating('exit 1', [], [() => ({})])
    const from = getFinding(w.db, id)!
    const keep = (...seen: string[]) =>
        keepNoticed(w.db, from, 'Update it', seen, w.ctx.now())
    const all = () =>
        w.db
            .query<{ id: string }, []>(
                "SELECT id FROM findings WHERE detector = 'review/noticed'",
            )
            .all()
    keep('', '   ')
    expect(all()).toEqual([])
    keep(BUTTON)
    const [row] = all()
    transition(w.db, row!.id, 'dismissed', {
        actor: 'user',
        now: w.ctx.now(),
    })
    keep(`${BUTTON}.`)
    expect(all()).toHaveLength(1)
})
