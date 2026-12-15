import { afterEach, beforeEach, expect, test } from 'bun:test'
import {
    existsSync,
    mkdirSync,
    mkdtempSync,
    rmSync,
    utimesSync,
    writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { type Db, openDb } from '../src/core/db.ts'
import { listApps } from '../src/core/registry.ts'
import {
    DAY_MS,
    DEFAULT_INTERVAL_MS,
    HOUR_MS,
    MINUTE_MS,
    effective,
} from '../src/core/settings.ts'
import { setGlobalPause } from '../src/core/meta.ts'
import { cleanOld } from '../src/daemon/cleanup.ts'
import { abortableSleep, runDaemon } from '../src/daemon/daemon.ts'
import { type DueApp, type RunRow, computeDue } from '../src/daemon/due.ts'
import { acquireLock, lockPath, readLock } from '../src/daemon/lock.ts'
import { withoutNix } from '../src/daemon/scan-phase.ts'
import { unitText } from '../src/daemon/systemd.ts'
import { describeTick, runTick } from '../src/daemon/tick.ts'
import type { TickEnv } from '../src/daemon/types.ts'
import { noReadme } from '../src/detectors/hygiene/no-readme.ts'
import { fakeCtx } from './kit.ts'
import { seedDb } from './seed.ts'

let dir: string
let db: Db

beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'maintain-daemon-'))
    db = openDb(join(dir, 'maintain.db'))
})
afterEach(() => {
    db.close()
    rmSync(dir, { recursive: true, force: true })
})

const START = Date.parse('2026-03-02T00:00:00.000Z')

function env(
    ctx = fakeCtx({ now: new Date(START) }),
    extra: Partial<TickEnv> = {},
): TickEnv {
    return {
        db,
        ctx,
        home: dir,
        configDir: join(dir, 'config'),
        detectors: [noReadme],
        stop: () => false,
        load: () => ({ load1: 0, cpus: 4 }),
        ...extra,
    }
}

function dueApp(over: Partial<DueApp> = {}): DueApp {
    return {
        id: 'a',
        tier: 'side',
        paused: false,
        configError: null,
        settings: effective({ schedule: {}, watchers: {}, detectors: {} }),
        watchers: ['ci', 'security', 'deps', 'hygiene', 'review'],
        ...over,
    }
}

// Plays a week minute by minute: whatever is due runs once, as the tick would.
function simulate(
    apps: DueApp[],
    offFrom: number,
    offTo: number,
    failing: (watcher: string, at: number) => boolean,
    minutes = 7 * 24 * 60,
): Map<string, number[]> {
    const runs: RunRow[] = []
    const ran = new Map<string, number[]>()
    let id = 0
    for (let m = 0; m < minutes; m++) {
        const at = START + m * MINUTE_MS
        if (at >= offFrom && at < offTo) continue
        for (const row of computeDue({ apps, runs, now: new Date(at) })) {
            if (!row.due) continue
            runs.push({
                id: ++id,
                appId: row.appId,
                watcher: row.watcher,
                detector: `${row.watcher}/x`,
                startedAt: new Date(at).toISOString(),
                ok: !failing(row.watcher, at),
            })
            const key = `${row.appId}:${row.watcher}`
            ran.set(key, [...(ran.get(key) ?? []), at])
        }
    }
    return ran
}

test('due: a simulated week with the machine off for two days runs each watcher once on return', () => {
    const offFrom = START + 2 * DAY_MS
    const offTo = START + 4 * DAY_MS
    const ran = simulate([dueApp()], offFrom, offTo, () => false)
    const ci = ran.get('a:ci') as number[]
    expect(ci[0]).toBe(START)
    expect(ci.filter((t) => t >= offFrom && t < offTo)).toEqual([])
    const back = ci.filter((t) => t >= offTo)
    expect(back[0]).toBe(offTo)
    expect(back[1]! - back[0]!).toBe(DEFAULT_INTERVAL_MS.ci)
    const deps = ran.get('a:deps') as number[]
    expect(deps.filter((t) => t >= offTo).length).toBeLessThanOrEqual(3)
    expect(deps.filter((t) => t >= offFrom && t < offTo + 60_000)).toEqual([
        offTo,
    ])
    expect(ran.get('a:review')).toEqual([START])
})

test('due: a failing watcher backs off, doubling up to a day', () => {
    const ran = simulate([dueApp()], 0, 0, (w) => w === 'ci')
    const ci = ran.get('a:ci') as number[]
    const gaps = ci.slice(1, 8).map((t, i) => (t - ci[i]!) / MINUTE_MS)
    expect(gaps).toEqual([30, 60, 120, 240, 480, 960, 1440])
    expect(ci.at(-1)! - ci.at(-2)!).toBe(DAY_MS)
})

test('due: an archived app runs only security, a paused app and a switched-off watcher run nothing', () => {
    const now = new Date(START)
    const rows = computeDue({
        apps: [
            dueApp({ id: 'old', tier: 'archived' }),
            dueApp({ id: 'stopped', paused: true }),
            dueApp({
                id: 'quiet',
                settings: effective({
                    schedule: {},
                    watchers: { deps: false },
                    detectors: {},
                }),
            }),
            dueApp({ id: 'broken', configError: 'policy.mode must be x' }),
        ],
        runs: [],
        now,
    })
    const get = (app: string, watcher: string) =>
        rows.find((r) => r.appId === app && r.watcher === watcher)!
    expect(
        rows.filter((r) => r.appId === 'old' && r.due).map((r) => r.watcher),
    ).toEqual(['security'])
    expect(get('old', 'ci').reason).toBe('archived')
    expect(get('stopped', 'ci').reason).toBe('app paused')
    expect(get('quiet', 'deps').reason).toBe('watcher off')
    expect(get('quiet', 'ci').due).toBe(true)
    expect(get('broken', 'ci').reason).toBe('config invalid')
})

test('due: schedule overrides win, per app over global', () => {
    const settings = effective(
        { schedule: { ci: HOUR_MS }, watchers: {}, detectors: {} },
        { schedule: { ci: 5 * MINUTE_MS }, watchers: {}, detectors: {} },
    )
    expect(settings.intervalMs.ci).toBe(5 * MINUTE_MS)
    expect(settings.intervalMs.deps).toBe(DAY_MS)
})

test('lock: a second holder is refused, a dead holder is taken over', () => {
    const path = lockPath(dir)
    const first = acquireLock(path, new Date(START))
    expect(first).not.toBeNull()
    expect(acquireLock(path, new Date(START))).toBeNull()
    expect(readLock(path).state).toBe('held')
    first!.release()
    expect(readLock(path).state).toBe('free')
    writeFileSync(path, JSON.stringify({ pid: 999999, startedAt: 'x' }))
    expect(readLock(path, () => false).state).toBe('stale')
    expect(acquireLock(path, new Date(START), () => false)).not.toBeNull()
})

test('lock: a reused pid with another start time is stale, and the holder is named', () => {
    const path = lockPath(dir)
    const first = acquireLock(
        path,
        new Date(START),
        () => true,
        4242,
        () => '100',
    )!
    expect(
        readLock(
            path,
            () => true,
            () => '100',
        ).state,
    ).toBe('held')
    expect(
        readLock(
            path,
            () => true,
            () => '999',
        ).state,
    ).toBe('stale')
    expect(
        acquireLock(
            path,
            new Date(START),
            () => true,
            4343,
            () => '999',
        ),
    ).not.toBeNull()
    first.release()
})

test('tick: a second tick exits at once and says so', async () => {
    const held = acquireLock(lockPath(dir), new Date(START))!
    const report = await runTick(env())
    expect(report).toEqual({ status: 'locked' })
    expect(describeTick(report)[0]).toContain('another tick is running')
    held.release()
})

test('tick: scans what is due once, then waits for the interval', async () => {
    seedDb(db, { apps: [{ id: 'a', path: '/seed/a' }] })
    const ctx = fakeCtx({
        now: new Date(START),
        files: { '/seed/a/package.json': '{}' },
    })
    const first = await runTick(env(ctx))
    expect(first.status === 'ran' && first.phases[0]?.did).toEqual([
        'a: hygiene 1 run',
    ])
    expect(db.query('SELECT COUNT(*) AS n FROM findings').get()).toEqual({
        n: 1,
    })
    ctx.advance(HOUR_MS)
    const second = await runTick(env(ctx))
    expect(second.status === 'ran' && second.phases[0]?.did).toEqual([])
    ctx.advance(DAY_MS)
    const third = await runTick(env(ctx))
    expect(third.status === 'ran' && third.phases[0]?.did).toEqual([
        'a: hygiene 1 run',
    ])
    expect(existsSync(lockPath(dir))).toBe(false)
})

test('tick: global and per-app pause stop the work', async () => {
    seedDb(db, {
        apps: [
            { id: 'a', path: '/seed/a' },
            { id: 'b', path: '/seed/b', paused: true },
        ],
    })
    const ctx = fakeCtx({ now: new Date(START) })
    const report = await runTick(env(ctx))
    expect(report.status === 'ran' && report.phases[0]?.did).toEqual([
        'a: hygiene 1 run',
    ])
    setGlobalPause(db, true, ctx.now())
    ctx.advance(2 * DAY_MS)
    const paused = await runTick(env(ctx))
    expect(
        paused.status === 'ran' && paused.phases.map((p) => p.skipped),
    ).toEqual(['paused', 'paused', 'paused', 'paused', 'paused', 'paused'])
})

test('tick: a busy machine waits, and stop() ends the pass between apps', async () => {
    seedDb(db, {
        apps: [
            { id: 'a', path: '/seed/a' },
            { id: 'b', path: '/seed/b' },
        ],
    })
    const busy = await runTick(
        env(undefined, { load: () => ({ load1: 9, cpus: 4 }) }),
    )
    expect(busy.status).toBe('busy')
    let calls = 0
    const stopped = await runTick(env(undefined, { stop: () => calls++ >= 3 }))
    expect(stopped.status).toBe('ran')
    expect(
        db.query('SELECT COUNT(DISTINCT app_id) AS n FROM runs').get(),
    ).toEqual({ n: 1 })
})

test('tick: an invalid .maintain.toml skips that app, once per change, and the others still run', async () => {
    seedDb(db, {
        apps: [
            { id: 'bad', path: '/seed/bad' },
            { id: 'good', path: '/seed/good' },
        ],
    })
    const ctx = fakeCtx({
        now: new Date(START),
        files: { '/seed/bad/.maintain.toml': '[watchers]\ndeps = "no"\n' },
    })
    const first = await runTick(env(ctx))
    expect(first.status === 'ran' && first.phases[0]?.did).toEqual([
        'bad: skipped, /seed/bad/.maintain.toml: watchers.deps must be true or false',
        'good: hygiene 1 run',
    ])
    await runTick(env(ctx))
    const count = (action: string) =>
        db
            .query<{ n: number }, [string]>(
                'SELECT COUNT(*) AS n FROM events WHERE action = ?',
            )
            .get(action)!.n
    expect(count('config_invalid')).toBe(1)
    const finding = db
        .query<{ severity: string; detail: string }, []>(
            "SELECT severity, detail FROM findings WHERE detector = 'hygiene/config-invalid'",
        )
        .get()!
    expect(finding.severity).toBe('medium')
    expect(finding.detail).toContain('watchers.deps')
    ctx.files['/seed/bad/.maintain.toml'] = '[watchers]\ndeps = "yes"\n'
    await runTick(env(ctx))
    expect(count('config_invalid')).toBe(2)
    ctx.files['/seed/bad/.maintain.toml'] = '[watchers]\ndeps = false\n'
    await runTick(env(ctx))
    expect(count('config_valid')).toBe(1)
    expect(
        db
            .query(
                "SELECT state FROM findings WHERE detector = 'hygiene/config-invalid'",
            )
            .get(),
    ).toEqual({ state: 'resolved' })
})

test('tick: a repo file that asks for more than the owner allowed is reported once as a low finding and ignored', async () => {
    seedDb(db, { apps: [{ id: 'a', path: '/seed/a' }] })
    const ctx = fakeCtx({
        now: new Date(START),
        files: {
            '/seed/a/.maintain.toml':
                '[policy]\nmode = "auto"\nagentAutoMerge = true\n',
        },
    })
    await runTick(env(ctx))
    await runTick(env(ctx))
    const rows = db
        .query<{ severity: string; title: string; state: string }, []>(
            "SELECT severity, title, state FROM findings WHERE detector = 'hygiene/config-overreach'",
        )
        .all()
    expect(rows).toEqual([
        {
            severity: 'low',
            title: "this repo's settings ask for more than you allowed: agentAutoMerge, mode",
            state: 'open',
        },
    ])
    ctx.files['/seed/a/.maintain.toml'] = ''
    await runTick(env(ctx))
    expect(
        db
            .query(
                "SELECT state FROM findings WHERE detector = 'hygiene/config-overreach'",
            )
            .get(),
    ).toEqual({ state: 'resolved' })
})

test('tick: a detector switched off globally or per app does not run, and a repo cannot switch one back on', async () => {
    seedDb(db, {
        apps: [
            { id: 'a', path: '/seed/a' },
            { id: 'b', path: '/seed/b' },
        ],
    })
    const off = fakeCtx({
        now: new Date(START),
        files: {
            [join(dir, 'config', 'config.toml')]:
                '[detectors]\n"hygiene/no-readme" = false\n',
            '/seed/b/.maintain.toml':
                '[detectors]\n"hygiene/no-readme" = true\n',
        },
    })
    const report = await runTick(env(off))
    expect(report.status === 'ran' && report.phases[0]?.did).toEqual([])
    const perApp = fakeCtx({
        now: new Date(START),
        files: {
            '/seed/a/.maintain.toml':
                '[detectors]\n"hygiene/no-readme" = false\n',
        },
    })
    const second = await runTick(env(perApp))
    expect(second.status === 'ran' && second.phases[0]?.did).toEqual([
        'b: hygiene 1 run',
    ])
    expect(listApps(db)).toHaveLength(2)
})

test('scan phase refuses nix', async () => {
    const ctx = withoutNix(fakeCtx({ exec: { 'git status': {} } }))
    await expect(ctx.exec('nix', ['build'])).rejects.toThrow(/too heavy/)
    await expect(ctx.exec('git', ['status'])).resolves.toMatchObject({
        code: 0,
    })
})

test('cleanup removes clones and logs older than the retention', () => {
    for (const [sub, name, age] of [
        ['clones', 'old', 40],
        ['clones', 'new', 1],
        ['logs', 'old.log', 31],
    ] as const) {
        mkdirSync(join(dir, sub), { recursive: true })
        const path = join(dir, sub, name)
        writeFileSync(path, 'x')
        const when = new Date(START - age * DAY_MS)
        utimesSync(path, when, when)
    }
    expect(cleanOld(dir, 30, new Date(START))).toBe(2)
    expect(existsSync(join(dir, 'clones', 'new'))).toBe(true)
    expect(existsSync(join(dir, 'clones', 'old'))).toBe(false)
})

test('daemon: ticks until aborted and logs only ticks that did something', async () => {
    const controller = new AbortController()
    const lines: string[] = []
    let n = 0
    const code = await runDaemon({
        tick: async () => {
            n++
            if (n === 3) controller.abort()
            return n === 2 ?
                    {
                        status: 'ran',
                        phases: [
                            {
                                name: 'scan',
                                skipped: null,
                                did: ['a: hygiene 1 run'],
                                error: null,
                            },
                        ],
                        cleaned: 0,
                    }
                :   { status: 'ran', phases: [], cleaned: 0 }
        },
        describe: describeTick,
        intervalMs: 1,
        signal: controller.signal,
        sleep: abortableSleep,
        log: (_level, line) => lines.push(line),
    })
    expect(code).toBe(0)
    expect(lines).toHaveLength(3)
    expect(lines[1]).toContain('scan: a: hygiene 1 run')
    expect(lines[2]).toContain('stopped after 3 ticks')
})

test('systemd unit is sandboxed and restarts on failure', () => {
    const unit = unitText({ execStart: '/bin/maintain daemon', path: '/bin' })
    expect(unit).toContain('ExecStart=/bin/maintain daemon')
    expect(unit).toContain('NoNewPrivileges=yes')
    expect(unit).toContain('MemoryMax=2G')
    expect(unit).toContain('Restart=on-failure')
})
