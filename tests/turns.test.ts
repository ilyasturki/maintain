import { afterEach, expect, test } from 'bun:test'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { homeOf, projectOf } from '../src/api/home.ts'
import type { QueryEnv } from '../src/api/queries.ts'
import { copiesDir } from '../src/core/copies.ts'
import { realCtx } from '../src/core/ctx.ts'
import { type Db, openDb } from '../src/core/db.ts'
import { folderKey } from '../src/core/registry.ts'
import { setMeta } from '../src/core/meta.ts'
import { acquireLock, daemonLockPath } from '../src/daemon/lock.ts'
import { processQueue } from '../src/fix/queue.ts'
import { makeHome } from './kit.ts'
import { type SeedFinding, type SeedSpec, seedDb } from './seed.ts'
import { stubEngine } from './stub-engine.ts'

const NOW = new Date('2026-06-10T10:00:00.000Z')
const ago = (minutes: number): string =>
    new Date(NOW.getTime() - minutes * 60_000).toISOString()

const cleanups: (() => unknown)[] = []
afterEach(() => {
    for (const clean of cleanups.splice(0).toReversed()) clean()
})

const tried = (app: string, times: number): SeedFinding => ({
    app,
    watcher: 'deps',
    detector: 'deps/tried',
    fix: 'agent',
    title: 'Update the reader',
    state: 'dismissed',
    attempts: Array.from({ length: times }, (_, i) => ({
        how: 'agent' as const,
        outcome: 'agent_failed' as const,
        startedAt: ago(300 - i),
        finishedAt: ago(299 - i),
    })),
})
const waiting = (
    app: string,
    extra: Partial<SeedFinding> = {},
): SeedFinding => ({
    app,
    watcher: 'deps',
    fix: 'agent',
    title: 'Update the calendar',
    ...extra,
})
const app = (id: string) => ({
    id,
    name: `TEST ${id}`,
    focus: 'maintain' as const,
    freedom: 'ask' as const,
    startedAt: ago(5000),
})

type Bench = {
    env: QueryEnv
    db: Db
    folder(id: string): string
    ids: string[]
}

function bench(spec: SeedSpec): Bench {
    const home = makeHome()
    cleanups.push(() => home.cleanup())
    const dir = home.env.MAINTAIN_HOME as string
    const configDir = home.env.XDG_CONFIG_HOME as string
    mkdirSync(configDir, { recursive: true })
    writeFileSync(
        join(configDir, 'config.toml'),
        '[fix]\nallowUnsandboxed = true\n',
    )
    const db = openDb(':memory:')
    cleanups.push(() => db.close())
    const folder = (id: string): string => join(dir, 'theirs', id)
    for (const { id } of spec.apps ?? [])
        mkdirSync(folder(id), { recursive: true })
    const ids = seedDb(db, {
        ...spec,
        apps: (spec.apps ?? []).map((one) => ({
            path: folder(one.id),
            ...one,
        })),
    })
    const lock = acquireLock(daemonLockPath(dir), new Date())
    cleanups.push(() => lock?.release())
    const env: QueryEnv = {
        db,
        ctx: { ...realCtx({ quiet: true }), now: () => NOW },
        configDir,
        home: dir,
        version: '1',
        engine: stubEngine(),
        runner: { nudge: () => {}, working: () => [] },
    }
    return { env, db, folder, ids }
}

test('the limit of tries is said on home and on the app, with when it goes on', async () => {
    const { env } = bench({
        apps: [app('busy'), app('club')],
        findings: [tried('busy', 60), waiting('club')],
    })
    const words = /^Today's 60 tries are used up, goes on tomorrow at /
    const home = await homeOf(env)
    expect(home.status.head).toBe('Running.')
    expect(home.status.line).toMatch(words)
    expect(home.apps.find((one) => one.id === 'club')?.line).toMatch(words)
    expect((await projectOf(env, 'club')).says).toMatch(words)
})

test('home says the limit while an order of the user goes on', async () => {
    const { env } = bench({
        apps: [app('busy'), app('club')],
        findings: [
            tried('busy', 60),
            waiting('club'),
            waiting('busy', {
                change: { asked: 'Add a search', what: 'Add a search' },
            }),
        ],
    })
    const { status } = await homeOf(env)
    expect(status.line).toMatch(/^Today's 60 tries are used up/)
})

test('the last tries of the day are kept for the apps that had fewer', async () => {
    const { env } = bench({
        apps: ['a', 'b', 'c', 'd'].map(app),
        findings: [tried('a', 58), ...['a', 'b', 'c'].map((id) => waiting(id))],
    })
    const { apps } = await homeOf(env)
    const line = (id: string) => apps.find((one) => one.id === id)?.line
    expect(line('a')).toMatch(
        /^The tries left today are for your other apps, goes on tomorrow at /,
    )
    expect(line('b')).toBe('Next: Update the calendar')
    expect(line('c')).toBe('Next: Update the calendar')
})

test('an app nobody waits behind may use every try', async () => {
    const { env } = bench({
        apps: ['a', 'b'].map(app),
        findings: [tried('a', 59), waiting('a')],
    })
    expect((await homeOf(env)).apps[0]?.line).toBe('Next: Update the calendar')
})

test('an app that made its changes of the day says so, and home names it', async () => {
    const { env } = bench({
        apps: [app('shop')],
        findings: [
            {
                ...tried('shop', 0),
                attempts: Array.from({ length: 5 }, () => ({
                    how: 'agent' as const,
                    outcome: 'proposed' as const,
                    startedAt: ago(60),
                    finishedAt: ago(59),
                })),
            },
            waiting('shop'),
        ],
    })
    const home = await homeOf(env)
    expect(home.status.line).toMatch(
        /^TEST shop made its 5 changes of the day, those waiting for your yes included, goes on tomorrow at /,
    )
    expect(home.apps[0]?.line).toMatch(/^It made its 5 changes of the day/)
})

test('a try that failed and comes back is only in what is coming up', async () => {
    const { env, ids } = bench({
        apps: [app('shop')],
        findings: [
            waiting('shop', {
                change: { failure: 'The app did not start after the change.' },
                attempts: [
                    {
                        how: 'agent',
                        outcome: 'failed_gate',
                        startedAt: ago(12),
                        finishedAt: ago(10),
                    },
                ],
            }),
        ],
    })
    const project = await projectOf(env, 'shop')
    expect(project.coming.map((change) => change.id)).toEqual(ids)
    expect(project.done).toEqual([])
    expect((await homeOf(env)).done).toEqual([])
})

test('nothing is said done since before the program was installed', async () => {
    const { env, db } = bench({ apps: [app('shop')] })
    db.query('UPDATE apps SET added_at = ?').run(ago(30))
    expect((await homeOf(env)).doneSince).toBe(ago(30))
})

const pass = ({ env, db }: Bench) =>
    processQueue(env.ctx, {
        db,
        home: env.home,
        configDir: env.configDir,
        detectors: [],
        engine: env.engine,
    })

test('a deleted folder with nothing online stops the app and says what to do', async () => {
    const b = bench({ apps: [app('shop')], findings: [waiting('shop')] })
    rmSync(b.folder('shop'), { recursive: true })
    expect((await pass(b)).attempts).toEqual([])
    const words =
        'Its folder is no longer on this computer, so nothing is done. Put it back where it was, or remove this app.'
    const home = await homeOf(b.env)
    expect(home.apps[0]?.line).toBe(words)
    expect(home.status.sentence).toBe(
        'Running, the folder of TEST shop is no longer on this computer',
    )
    expect(home.status).toMatchObject({
        folderGone: true,
        line: 'The folder of TEST shop is no longer on this computer.',
    })
    expect((await projectOf(b.env, 'shop')).says).toBe(words)

    mkdirSync(b.folder('shop'))
    b.db.query("UPDATE findings SET state = 'dismissed'").run()
    await pass(b)
    expect((await homeOf(b.env)).apps[0]?.line).not.toContain('folder')
})

test('a deleted folder whose app is online is said while the work goes on', async () => {
    const b = bench({ apps: [app('shop')] })
    const copy = join(copiesDir(b.env.home), 'shop')
    mkdirSync(copy, { recursive: true })
    b.db.query('UPDATE apps SET path = ?').run(copy)
    setMeta(b.db, folderKey('shop'), b.folder('shop'))
    await pass(b)
    expect((await projectOf(b.env, 'shop')).notes).toEqual([])
    rmSync(b.folder('shop'), { recursive: true })
    await pass(b)
    expect((await projectOf(b.env, 'shop')).notes[0]).toStartWith(
        'Its folder is no longer on this computer. The work goes on',
    )
    setMeta(b.db, 'online:shop', null)
    expect((await homeOf(b.env)).apps[0]?.line).toBe(
        'Its folder is no longer on this computer. Put it back, or remove the app',
    )
})
