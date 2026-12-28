import { afterEach, beforeEach, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { withGitAccess } from '../src/core/access.ts'
import { execKey, realCtx } from '../src/core/ctx.ts'
import { sandboxProbeArgv } from '../src/fix/sandbox.ts'
import { type Db, openDb } from '../src/core/db.ts'
import { setMeta } from '../src/core/meta.ts'
import { addApp } from '../src/core/registry.ts'
import { discover } from '../src/daemon/discover.ts'
import { DETECTORS } from '../src/detectors/index.ts'
import { runDoctor } from '../src/daemon/doctor.ts'
import { lockPath } from '../src/daemon/lock.ts'
import { listWatchers } from '../src/daemon/watchers.ts'
import type { FakeExecHandler } from '../src/core/ctx.ts'
import { fakeCtx, git, makeRepo } from './kit.ts'

let dir: string
let db: Db
beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'maintain-health-'))
    db = openDb(join(dir, 'maintain.db'))
})
afterEach(() => {
    db.close()
    rmSync(dir, { recursive: true, force: true })
})

const NOW = new Date('2026-03-02T12:00:00.000Z')
const PROBE = execKey('bwrap', sandboxProbeArgv())

const TOOLS: Record<string, FakeExecHandler> = {
    'git --version': { stdout: 'git version 2.50.0\n' },
    'gh --version': { stdout: 'gh version 2.70.0\n' },
    'gh auth status': {},
    'nix --version': { stdout: 'nix (Nix) 2.30\n' },
    'osv-scanner --version': { stdout: 'osv-scanner 2.0\n' },
    'gitleaks version': { stdout: '8.28\n' },
    [PROBE]: {},
    'gitleaks --version': { stdout: '8.28\n' },
    'claude --version': { stdout: '2.1.0 (Claude Code)\n' },
    'claude auth status': {
        stdout: JSON.stringify({ loggedIn: true, authMethod: 'claude.ai' }),
    },
}

async function doctor(
    exec: Record<string, FakeExecHandler>,
    env: Record<string, string | undefined> = {},
    free = 50 * 1024 ** 3,
) {
    setMeta(db, 'last_tick', NOW.toISOString())
    return runDoctor({
        db,
        ctx: fakeCtx({ now: NOW, exec }),
        home: dir,
        env,
        diskFreeBytes: () => free,
    })
}

const row = (r: Awaited<ReturnType<typeof doctor>>, id: string) =>
    r.checks.find((c) => c.id === id)!

test('doctor says whether the sandbox is active', async () => {
    const on = await doctor(TOOLS)
    expect(row(on, 'sandbox').ok).toBe(true)
    expect(row(on, 'sandbox').detail).toContain('active')
    const { [PROBE]: _, ...without } = TOOLS
    const off = await doctor(without)
    expect(row(off, 'sandbox').ok).toBe(false)
    expect(row(off, 'sandbox').detail).toContain('inactive')
    expect(row(off, 'sandbox').fix).toContain('bubblewrap')
    expect(row(off, 'sandbox').required).toBe(true)
    expect(row(off, 'sandbox').detail).toContain('fixing is off')
    expect(off.ok).toBe(false)
})

test('doctor: everything present is ok', async () => {
    const result = await doctor(TOOLS)
    expect(result.checks.filter((c) => !c.ok)).toEqual([])
    expect(result.ok).toBe(true)
    expect(row(result, 'claude').detail).toContain('billing: subscription')
})

for (const [id, keys] of [
    ['git', ['git --version']],
    ['gh', ['gh --version', 'gh auth status']],
    ['nix', ['nix --version']],
    ['osv-scanner', ['osv-scanner --version']],
    ['gitleaks', ['gitleaks version', 'gitleaks --version']],
    ['claude', ['claude --version', 'claude auth status']],
] as const) {
    test(`doctor: ${id} missing is reported with a fix`, async () => {
        const exec = { ...TOOLS }
        for (const key of keys) delete exec[key]
        const result = await doctor(exec)
        const check = row(result, id)
        expect(check.ok).toBe(false)
        expect(check.fix).toBeTruthy()
        expect(result.checks.filter((c) => !c.ok).map((c) => c.id)).toEqual([
            id,
        ])
        expect(result.ok).toBe(id !== 'git')
    })
}

test('doctor: gh present but not logged in, claude not logged in', async () => {
    const result = await doctor({
        ...TOOLS,
        'gh auth status': { code: 1 },
        'claude auth status': {
            stdout: JSON.stringify({ loggedIn: false }),
            code: 1,
        },
    })
    expect(row(result, 'gh').detail).toContain('not logged in')
    expect(row(result, 'claude').fix).toContain('claude auth login')
})

test('doctor in a container names the options of docker run, not an install', async () => {
    const { [PROBE]: _, ...without } = TOOLS
    const result = await runDoctor({
        db,
        ctx: fakeCtx({
            now: NOW,
            exec: { ...without, 'bwrap --version': { stdout: 'bubblewrap\n' } },
            files: {
                '/.dockerenv': '',
                '/proc/self/attr/current': 'docker-default (enforce)\n',
            },
        }),
        home: dir,
        env: {},
        diskFreeBytes: () => 50 * 1024 ** 3,
    })
    const fix = row(result, 'sandbox').fix
    expect(fix).toContain('--security-opt apparmor=unconfined')
    expect(fix).not.toContain('install bubblewrap')
})

test('doctor: signed in by the GitHub App, the App is what is tried', async () => {
    const asApp = (answer: FakeExecHandler) =>
        runDoctor({
            db,
            ctx: {
                ...fakeCtx({
                    now: NOW,
                    exec: {
                        ...TOOLS,
                        'gh auth status': { code: 1 },
                        'gh api installation/repositories?per_page=1': answer,
                    },
                }),
                signIn: async () => ({ by: 'app', login: 'x[bot]' }),
            },
            home: dir,
            env: {},
            diskFreeBytes: () => 50 * 1024 ** 3,
        })
    expect(row(await asApp({}), 'gh').ok).toBe(true)
    const removed = row(await asApp({ code: 1 }), 'gh')
    expect(removed.ok).toBe(false)
    expect(removed.fix).toBe('connect GitHub again')
})

test('doctor: settings that cannot be read are told, not thrown', async () => {
    const result = await runDoctor({
        db,
        ctx: withGitAccess(
            fakeCtx({
                now: NOW,
                exec: TOOLS,
                files: { '/config/config.toml': '[git]\ntokenfile = "x"\n' },
            }),
            { configDir: '/config', env: {} },
        ),
        home: dir,
        env: {},
        diskFreeBytes: () => 50 * 1024 ** 3,
    })
    expect(row(result, 'gh').detail).toContain('tokenFile or tokenCommand')
    expect(row(result, 'git').ok).toBe(true)
})

test('doctor: an API key reaches the agent and is said to be what pays', async () => {
    const result = await doctor(TOOLS, { ANTHROPIC_API_KEY: 'sk-x' })
    const claude = row(result, 'claude')
    expect(claude.ok).toBe(true)
    expect(claude.detail).toContain('your API key')
    expect(JSON.stringify(result)).not.toContain('sk-x')
})

test('doctor: database, tick age, stale lock and low disk', async () => {
    writeFileSync(
        lockPath(dir),
        JSON.stringify({ pid: 999999, startedAt: 'x' }),
    )
    const result = await doctor(TOOLS, {}, 100 * 1024 ** 2)
    expect(row(result, 'database').detail).toContain('integrity ok')
    expect(row(result, 'lock').detail).toContain('stale')
    expect(row(result, 'disk').ok).toBe(false)
    setMeta(db, 'last_tick', new Date(NOW.getTime() - 3_600_000).toISOString())
    const old = await runDoctor({
        db,
        ctx: fakeCtx({ now: NOW, exec: TOOLS }),
        home: dir,
        env: {},
        diskFreeBytes: () => 2 ** 40,
    })
    expect(row(old, 'tick').detail).toContain('60 min ago')
    expect(row(old, 'tick').ok).toBe(false)
})

function moveRepo(name: string, where: string): string {
    const repo = makeRepo({ files: { 'package.json': '{}' } })
    const target = join(where, name)
    Bun.spawnSync(['mv', repo.path, target])
    return target
}

test('discover: finds repos, skips worktrees, submodules, nested depth and added ones', async () => {
    const root = join(dir, 'projects')
    mkdirSync(root)
    const alpha = moveRepo('alpha', root)
    const beta = moveRepo('beta', root)
    mkdirSync(join(root, 'group'))
    moveRepo('nested', join(root, 'group'))
    mkdirSync(join(root, 'a', 'b', 'c'), { recursive: true })
    moveRepo('too-deep', join(root, 'a', 'b', 'c'))
    git(alpha, 'worktree', 'add', '-q', join(root, 'alpha-wt'), '-b', 'wt')
    mkdirSync(join(root, 'sub'))
    writeFileSync(
        join(root, 'sub', '.git'),
        'gitdir: ../alpha/.git/modules/sub\n',
    )
    mkdirSync(join(root, 'node_modules', 'dep'), { recursive: true })
    const ctx = realCtx({ quiet: true })
    await addApp(db, ctx, beta)
    const found = await discover(db, ctx, [root], 2)
    expect(found.candidates.map((c) => c.name)).toEqual(['alpha', 'nested'])
    expect(found.candidates[0]).toMatchObject({
        stacks: ['node'],
        remote: null,
        tier: 'side',
    })
    expect(found.alreadyAdded).toEqual([beta])
    expect(found.skipped.map((s) => s.why).toSorted()).toEqual([
        'submodule',
        'worktree',
    ])
    const shallow = await discover(db, ctx, [root], 1)
    expect(shallow.candidates.map((c) => c.name)).toEqual(['alpha'])
})

test('watchers: lists each watcher and detector with its state', async () => {
    const app = await addApp(db, realCtx({ quiet: true }), makeRepo().path)
    const ctx = fakeCtx({
        now: NOW,
        files: {
            [join(dir, 'config', 'config.toml')]:
                '[watchers]\ndeps = false\n[detectors]\n"hygiene/no-readme" = false\n',
        },
    })
    const listing = await listWatchers(db, ctx, join(dir, 'config'), DETECTORS)
    expect(listing.watchers.find((w) => w.watcher === 'deps')?.state).toBe(
        'off',
    )
    expect(listing.watchers.find((w) => w.watcher === 'ci')?.state).toBe('on')
    expect(listing.watchers.find((w) => w.watcher === 'review')?.state).toBe(
        'no detector yet',
    )
    expect(
        listing.detectors.find((d) => d.id === 'hygiene/no-readme'),
    ).toMatchObject({ state: 'off' })
    expect(app).toBeTruthy()
})

test('doctor: says which gh config dir and which claude login it read', async () => {
    const result = await doctor(TOOLS, {
        HOME: '/home/someone',
        GH_CONFIG_DIR: '/data/gh',
        CLAUDE_CONFIG_DIR: '/data/claude',
    })
    expect(row(result, 'gh').detail).toContain('read from /data/gh')
    expect(row(result, 'claude').detail).toContain('read from /data/claude')
    const plain = await doctor(TOOLS, { HOME: '/home/someone' })
    expect(row(plain, 'gh').detail).toContain('/home/someone/.config/gh')
    expect(row(plain, 'claude').detail).toContain('/home/someone/.claude')
})

test('doctor: a config.toml with an unknown key is a required failure naming the key', async () => {
    const configDir = join(dir, 'config')
    const files = { [join(configDir, 'config.toml')]: '[bogus]\na = 1\n' }
    setMeta(db, 'last_tick', NOW.toISOString())
    const result = await runDoctor({
        db,
        ctx: fakeCtx({ now: NOW, exec: TOOLS, files }),
        home: dir,
        configDir,
        env: {},
        diskFreeBytes: () => 50 * 1024 ** 3,
    })
    const config = row(result, 'config')
    expect(config).toMatchObject({ ok: false, required: true })
    expect(config.detail).toContain('unknown key bogus')
    expect(result.ok).toBe(false)
})
