import { afterEach, expect, test } from 'bun:test'
import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { actOnChange, actTogether, removeProject } from '../src/api/actions.ts'
import { changeOf } from '../src/api/change.ts'
import { homeOf } from '../src/api/home.ts'
import { insertAttempt } from '../src/core/attempts.ts'
import { realCtx } from '../src/core/ctx.ts'
import type { Detector } from '../src/core/detector.ts'
import { recordEvent } from '../src/core/events.ts'
import { getFinding, setIntent, transition } from '../src/core/finding.ts'
import {
    addApp,
    setFreedom,
    setMode,
    setPaused,
    setRules,
} from '../src/core/registry.ts'
import { scan } from '../src/core/scan.ts'
import type { Intent } from '../src/core/types.ts'
import { type Shown, keepYes, shownOf } from '../src/core/yes.ts'
import { startRunner } from '../src/daemon/runner.ts'
import { ENDINGS } from '../src/fix/endings.ts'
import { attemptFix, giveUpIntent, processQueue } from '../src/fix/index.ts'
import { recoverInterrupted } from '../src/fix/recover.ts'
import { sandboxAvailable } from '../src/fix/sandbox.ts'
import { REDO } from '../src/fix/stuck.ts'
import { NOT_AS_SHOWN } from '../src/fix/verdict.ts'
import {
    BASE_FILES,
    type World,
    type WorldOptions,
    fail,
    fakeGithub,
    makeWorld,
    ok,
} from './fixkit.ts'
import { cli, git, makeRepo } from './kit.ts'
import { scriptedEngine } from './scripted-engine.ts'
import { until } from './stub-engine.ts'
import {
    KINDS,
    type KindName,
    type Registry,
    filesOf,
    installPrograms,
    outdatedPackages,
    registryOf,
} from './packages-kit.ts'

const cleanups: (() => unknown)[] = []
afterEach(async () => {
    for (const clean of cleanups.splice(0).toReversed()) await clean()
})

const ASKS = '[verify]\ncommand = "sh test.sh"\n[policy]\nmode = "propose"\n'

type App = {
    w: World
    registry: Registry
    ids: Record<string, string>
    online(): Record<string, string>
}

// Several pull requests at once, and a merge GitHub refuses when two changed the same lines.
function github(w: World): void {
    const hub = fakeGithub(w)
    const answer = w.gh.handler
    const bare = w.repo.remotePath as string
    w.gh.handler = (call) => {
        const [group, action, url] = call.args
        if (group !== 'pr' || action !== 'merge') return answer(call)
        const head = hub.created[Number(url?.split('/').at(-1)) - 1]
        const tip = git(bare, 'rev-parse', `refs/heads/${head}`)
        if (
            git(bare, 'merge-base', 'main', tip)
            !== git(bare, 'rev-parse', 'main')
        )
            return fail('the merge commit cannot be cleanly created')
        git(bare, 'update-ref', 'refs/heads/main', tip)
        git(bare, 'update-ref', '-d', `refs/heads/${head}`)
        hub.merged.push(tip)
        return ok()
    }
}

// An app with these packages, and one update ready for each that has a newer version.
async function ready(
    kindName: KindName,
    versions: Record<string, string>,
    latest: Record<string, string>,
    { sandboxed, ...options }: WorldOptions & { sandboxed?: boolean } = {},
): Promise<App> {
    const kind = KINDS[kindName]
    const registry = registryOf(latest)
    const w = await makeWorld({
        config: ASKS,
        ownerCheckedOut: true,
        detectors: [outdatedPackages(kind, registry)],
        ...options,
        files: { ...filesOf(kind, versions), ...options.files },
    })
    cleanups.push(() => w.cleanup())
    if (options.remote) github(w)
    if (sandboxed) {
        w.env.sandbox = undefined
        w.env.allowUnsandboxed = undefined
        w.env.browser = null
    }
    installPrograms(w, kind, registry)
    await w.scanAll()
    const ids: Record<string, string> = {}
    for (const { id, subject } of w.db
        .query<{ id: string; subject: string }, []>(
            'SELECT id, subject FROM findings ORDER BY subject',
        )
        .all()) {
        ids[subject] = id
        expect(await attemptFix(w.env, id)).toMatchObject({
            status: 'proposed',
        })
    }
    registry.ran = []
    return {
        w,
        registry,
        ids,
        online: () =>
            kind.read(
                Object.fromEntries(
                    kind.files.map((file) => [file, w.online(file)]),
                ),
            ),
    }
}

const asking = (w: World) =>
    ({ ...w.env, version: '1' }) as unknown as Parameters<typeof changeOf>[0]
const page = (w: World, id: string) => changeOf(asking(w), id)

// What "Yes to all" leaves for the program to do.
function yesToAll({ w, ids }: App): void {
    for (const id of Object.values(ids))
        setIntent(w.db, id, 'approve', { actor: 'user', now: w.clock.at })
}

const TWO = [
    { alpha: '1.0.0', beta: '1.0.0' },
    { alpha: '1.2.0', beta: '2.0.0' },
] as const

test.each(Object.keys(KINDS) as KindName[])(
    'two updates of the same list go online from one yes: %s',
    async (kind) => {
        const app = await ready(kind, ...TWO)
        yesToAll(app)
        await processQueue(app.w.ctx, app.w.env)
        for (const id of Object.values(app.ids))
            expect(await page(app.w, id)).toMatchObject({
                state: 'online',
                failure: null,
            })
        expect(app.online()).toEqual(TWO[1])
    },
)

const press = (w: World, id: string, intent: Intent) =>
    setIntent(w.db, id, intent, { actor: 'user', now: w.clock.at })
const pass = ({ w }: App) => processQueue(w.ctx, w.env)

const THREE = [
    { alpha: '1.0.0', beta: '1.0.0', gamma: '1.0.0' },
    { alpha: '1.2.0', beta: '2.0.0', gamma: '1.1.0' },
] as const

// Someone else sends a change to the place the app is kept.
function elsewhere({ w }: App, files: Record<string, string>): void {
    const other = makeRepo({ name: 'other' })
    cleanups.push(() => other.cleanup())
    other.git('fetch', '-q', w.repo.remotePath as string, 'main')
    other.git('reset', '-q', '--hard', 'FETCH_HEAD')
    other.commit('feat: from elsewhere', files)
    other.git('push', '-q', w.repo.remotePath as string, 'HEAD:main')
}

test('every update of a longer list goes online from one yes, each proven', async () => {
    const app = await ready('npm', ...THREE)
    yesToAll(app)
    await pass(app)
    expect(app.online()).toEqual(THREE[1])
    for (const id of Object.values(app.ids))
        expect(await page(app.w, id)).toMatchObject({ state: 'online' })
})

test('on GitHub too, both go online from one yes', async () => {
    const app = await ready('npm', ...TWO, { remote: true })
    yesToAll(app)
    await pass(app)
    expect(app.online()).toEqual(TWO[1])
})

test('a version published since the yes is not the one that goes online', async () => {
    const app = await ready('npm', ...TWO)
    yesToAll(app)
    app.registry.latest = { alpha: '1.9.0', beta: '2.7.0' }
    await pass(app)
    expect(app.online()).toEqual(TWO[1])
})

test('an update that waits keeps the name of what was made when a newer version is found', async () => {
    const app = await ready('npm', ...TWO)
    const beta = app.ids.beta as string
    const packages = () =>
        (getFinding(app.w.db, beta)!.evidence as { packages: unknown }).packages
    const shown = packages()
    app.registry.latest = { alpha: '1.2.0', beta: '2.7.0' }
    await app.w.scanAll()
    expect(packages()).toEqual(shown)
    press(app.w, beta, 'approve')
    await pass(app)
    expect(app.online().beta).toBe('2.0.0')
    await app.w.scanAll()
    expect(JSON.stringify(packages())).toContain('2.7.0')
})

test('what is online in a newer version already stays, and nothing is asked', async () => {
    const app = await ready('npm', ...TWO)
    const beta = app.ids.beta as string
    elsewhere(app, filesOf(KINDS.npm, { alpha: '1.0.0', beta: '2.4.0' }))
    app.registry.latest = { alpha: '1.2.0', beta: '2.4.0' }
    press(app.w, beta, 'approve')
    await pass(app)
    expect(app.online().beta).toBe('2.4.0')
    expect(app.registry.ran).toEqual([])
    expect(await page(app.w, beta)).toMatchObject({
        state: 'online',
        why: ENDINGS.already.failure,
        canUndo: false,
        failure: null,
    })
    app.registry.latest = { alpha: '1.2.0', beta: '3.0.0' }
    await app.w.scanAll()
    const next = await page(app.w, beta)
    expect(next.state).toBe('planned')
    expect(next.why).not.toContain('already')
})

test('an old copy that leaves is not said to take the package out', async () => {
    const app = await ready('npm', ...TWO)
    const { alpha, beta } = app.ids as { alpha: string; beta: string }
    press(app.w, alpha, 'approve')
    await pass(app)
    const lock = JSON.parse(app.w.online('package-lock.json')) as {
        packages: Record<string, { version: string }>
    }
    lock.packages['node_modules/beta/node_modules/alpha'] = { version: '0.9.0' }
    elsewhere(app, { 'package-lock.json': JSON.stringify(lock) })
    press(app.w, beta, 'approve')
    await pass(app)
    expect(await page(app.w, beta)).toMatchObject({
        state: 'ready',
        why: NOT_AS_SHOWN,
    })
})

const betaTwice = (top: string, deep: string | null) => ({
    'package-lock.json': JSON.stringify({
        packages: {
            'node_modules/beta': { version: top },
            ...(deep && {
                'node_modules/deep/node_modules/beta': { version: deep },
            }),
        },
    }),
})

test('an old copy that stays online is not taken for the update being there', async () => {
    const app = await ready(
        'npm',
        { beta: '1.5.0' },
        { beta: '2.0.0' },
        { files: betaTwice('1.5.0', '1.0.0') },
    )
    const beta = app.ids.beta as string
    elsewhere(app, {
        ...filesOf(KINDS.npm, { beta: '2.0.0' }),
        ...betaTwice('2.0.0', '1.0.0'),
    })
    app.registry.latest = { beta: '2.1.0' }
    press(app.w, beta, 'approve')
    await pass(app)
    expect(app.registry.ran).toEqual(['npm install beta@2.0.0'])
    expect(app.w.online('package-lock.json')).not.toContain('1.0.0')
})

test('an old copy the owner was never shown is not taken for the update being there', async () => {
    const byList: Detector = {
        id: 'deps/outdated',
        watcher: 'deps',
        title: 'Packages are recent',
        applies: () => true,
        async run(app) {
            const list = readFileSync(
                join(app.path, 'package-lock.json'),
                'utf8',
            )
            const current = /"version": ?"(1[^"]*)"/.exec(list)?.[1]
            if (!current) return []
            return [
                {
                    kind: 'outdated',
                    subject: 'beta',
                    severity: 'low',
                    title: 'New version of beta',
                    detail: 'beta has a newer version.',
                    evidence: {
                        class: 'major',
                        packages: [{ name: 'beta', current, target: '2.0.0' }],
                    },
                    fix: 'deterministic',
                    recipe: {
                        commands: [['npm', 'install', 'beta@2.0.0']],
                        network: true,
                        allowedPaths: ['package.json', 'package-lock.json'],
                    },
                },
            ]
        },
    }
    const app = await ready(
        'npm',
        { beta: '1.0.0' },
        { beta: '2.0.0' },
        { detectors: [byList] },
    )
    const beta = app.ids.beta as string
    elsewhere(app, {
        ...filesOf(KINDS.npm, { beta: '2.0.0' }),
        ...betaTwice('2.0.0', '1.1.0'),
    })
    press(app.w, beta, 'approve')
    await pass(app)
    expect(app.registry.ran).toEqual(['npm install beta@2.0.0'])
    expect((await page(app.w, beta)).why).not.toBe(ENDINGS.already.failure)
})

test('an update of several packages is not said to be online when one stayed behind', async () => {
    const [from, to] = TWO
    const both: Detector = {
        id: 'deps/outdated',
        watcher: 'deps',
        title: 'Packages are recent',
        applies: () => true,
        async run(app) {
            const text = readFileSync(join(app.path, 'package.json'), 'utf8')
            if (text.includes('1.2.0')) return []
            return [
                {
                    kind: 'outdated',
                    subject: 'group',
                    severity: 'low',
                    title: 'New versions of alpha and beta',
                    detail: 'Two packages have a newer version.',
                    evidence: {
                        class: 'major',
                        packages: [
                            {
                                name: 'alpha',
                                current: '1.0.0',
                                target: '1.2.0',
                            },
                            { name: 'beta', current: '1.0.0', target: '2.0.0' },
                        ],
                    },
                    fix: 'deterministic',
                    recipe: {
                        commands: [
                            ['npm', 'install', 'alpha@1.2.0', 'beta@2.0.0'],
                        ],
                        network: true,
                        allowedPaths: ['package.json', 'package-lock.json'],
                    },
                },
            ]
        },
    }
    const app = await ready('npm', from, to, { detectors: [both] })
    const id = app.ids.group as string
    elsewhere(app, filesOf(KINDS.npm, { alpha: '1.2.0', beta: '1.0.0' }))
    press(app.w, id, 'approve')
    await pass(app)
    expect(app.registry.ran).toEqual([])
    expect(await page(app.w, id)).toMatchObject({
        why: ENDINGS.partlyAlready.failure,
        canUndo: false,
    })
})

test('a package that became vulnerable since the yes is left for a later change, and nothing is asked', async () => {
    const fixed: Record<string, string> = { alpha: '1.2.0' }
    const vulnerable: Detector = {
        id: 'security/vuln',
        watcher: 'security',
        title: 'Locked packages have no known problems',
        applies: () => true,
        async run(app) {
            const now = KINDS.npm.read({
                'package.json': readFileSync(
                    join(app.path, 'package.json'),
                    'utf8',
                ),
            })
            const packages = Object.entries(fixed)
                .filter(([name, to]) => now[name] !== to)
                .map(([name, fixedIn]) => ({
                    name,
                    installed: now[name] as string,
                    fixedIn,
                }))
            if (packages.length === 0) return []
            return [
                {
                    kind: 'vuln',
                    subject: 'package-lock.json',
                    severity: 'high',
                    title: 'Vulnerable packages',
                    detail: 'Some packages have known problems.',
                    evidence: {
                        members: packages.map(
                            ({ name, installed }) => `${name} ${installed}`,
                        ),
                        packages,
                    },
                    fix: 'deterministic',
                    recipe: {
                        commands: [
                            [
                                'npm',
                                'install',
                                ...packages.map(
                                    ({ name, fixedIn }) => `${name}@${fixedIn}`,
                                ),
                            ],
                        ],
                        network: true,
                        allowedPaths: ['package.json', 'package-lock.json'],
                    },
                },
            ]
        },
    }
    const app = await ready('npm', ...THREE, { detectors: [vulnerable] })
    const id = app.ids['package-lock.json'] as string
    fixed.gamma = '1.1.0'
    elsewhere(
        app,
        filesOf(KINDS.npm, { alpha: '1.0.0', beta: '2.0.0', gamma: '1.0.0' }),
    )
    press(app.w, id, 'approve')
    await pass(app)
    expect(app.registry.ran).toEqual(['npm install alpha@1.2.0'])
    expect(app.online()).toEqual({
        alpha: '1.2.0',
        beta: '2.0.0',
        gamma: '1.0.0',
    })
    expect(await page(app.w, id)).toMatchObject({ state: 'online' })
})

const asked = (news: string): string =>
    NOT_AS_SHOWN.replace(' Look at it again.', ` ${news} Look at it again.`)

test.each([
    [
        'a package',
        (registry: Registry) => {
            registry.brings = { beta: { extra: '3.0.0' } }
        },
        asked('It now also brings extra 3.0.0.'),
    ],
    [
        'another version',
        (registry: Registry) => {
            registry.brings = { beta: { beta: '2.0.1' } }
        },
        asked('It now brings beta 2.0.1 instead of 2.0.0.'),
    ],
    [
        'a second version of a package',
        (registry: Registry) => {
            registry.writes = {
                'package-lock.json': JSON.stringify({
                    packages: {
                        'node_modules/alpha': { version: '1.2.0' },
                        'node_modules/beta': { version: '2.0.0' },
                        'node_modules/alpha/node_modules/beta': {
                            version: '1.5.0',
                        },
                    },
                }),
            }
        },
        asked('It now also brings beta 1.5.0.'),
    ],
    [
        'more packages than a sentence holds',
        (registry: Registry) => {
            registry.brings = {
                beta: {
                    beta: '2.0.1',
                    'one<b>': '1.0.0',
                    two: '2.0.0',
                    three: '3.0.0',
                    four: '4.0.0',
                },
            }
        },
        asked(
            'It now brings beta 2.0.1 instead of 2.0.0, four 4.0.0, one<b> 1.0.0 and 2 more.',
        ),
    ],
    [
        'a file',
        (registry: Registry) => {
            registry.writes = { 'moved.txt': 'moved\n' }
        },
        NOT_AS_SHOWN,
    ],
] as const)(
    '%s the owner was not shown is asked about, with why',
    async (_, change, why) => {
        const app = await ready('npm', ...TWO)
        const { alpha, beta } = app.ids as { alpha: string; beta: string }
        press(app.w, alpha, 'approve')
        await pass(app)
        change(app.registry)
        press(app.w, beta, 'approve')
        await pass(app)
        expect(await page(app.w, beta)).toMatchObject({ state: 'ready', why })
        expect(app.online()).toEqual({ alpha: '1.2.0', beta: '1.0.0' })
        await pass(app)
        expect(app.online().beta).toBe('1.0.0')
        press(app.w, beta, 'approve')
        await pass(app)
        expect(await page(app.w, beta)).toMatchObject({ state: 'online' })
    },
)

test('a check that fails once made again keeps it offline', async () => {
    const app = await ready('npm', ...TWO, {
        files: {
            'test.sh':
                '! { grep -q 1.2.0 package.json && grep -q 2.0.0 package.json; } || exit 1\necho " 3 pass"\n',
        },
    })
    yesToAll(app)
    app.w.env.engine = scriptedEngine()
    await pass(app)
    expect(app.online()).toEqual({ alpha: '1.0.0', beta: '2.0.0' })
    await pass(app)
    expect(app.online().alpha).toBe('1.0.0')
    expect((await page(app.w, app.ids.alpha as string)).state).not.toBe(
        'going-online',
    )
})

test('a paused app starts no AI to mend what was said yes to', async () => {
    const app = await ready('npm', ...TWO, {
        files: {
            'test.sh':
                '! { grep -q 1.2.0 package.json && grep -q 2.0.0 package.json; } || exit 1\necho " 3 pass"\n',
        },
    })
    const engine = scriptedEngine(() => ({}))
    app.w.env.engine = engine
    setPaused(app.w.db, app.w.ctx, app.w.app, true)
    yesToAll(app)
    await pass(app)
    await pass(app)
    expect(app.registry.ran).not.toEqual([])
    expect(engine.runs).toEqual([])
    expect(app.online()).toEqual({ alpha: '1.0.0', beta: '2.0.0' })
})

test('checks that prove less once it is made again are asked about, with why', async () => {
    const flag = join(tmpdir(), `one-yes-${randomUUID()}`)
    cleanups.push(() => rmSync(flag, { force: true }))
    const app = await ready('npm', ...TWO, {
        files: {
            'test.sh': `if [ -f "${flag}" ]; then echo " 0 pass"; else echo " 3 pass"; fi\n`,
        },
    })
    const beta = app.ids.beta as string
    writeFileSync(flag, '')
    elsewhere(app, filesOf(KINDS.npm, { alpha: '1.2.0', beta: '1.0.0' }))
    press(app.w, beta, 'approve')
    await pass(app)
    expect(await page(app.w, beta)).toMatchObject({
        state: 'ready',
        why: NOT_AS_SHOWN,
    })
    expect(app.online()).toEqual({ alpha: '1.2.0', beta: '1.0.0' })
})

test('a rule given while it is made again keeps it offline', async () => {
    const app = await ready('npm', ...TWO)
    const alpha = app.ids.alpha as string
    app.registry.during = () => {
        setRules(app.w.db, app.w.ctx, app.w.app, ['Never touch alpha.'])
    }
    app.w.env.engine = scriptedEngine()
    yesToAll(app)
    await pass(app)
    await pass(app)
    expect(app.registry.ran).not.toEqual([])
    expect(app.online()).toEqual({ alpha: '1.0.0', beta: '2.0.0' })
    expect((await page(app.w, alpha)).state).not.toBe('going-online')
})

const SERVER = `const { dependencies } = await Bun.file('package.json').json()
const both = dependencies.alpha === '^1.2.0' && dependencies.beta === '^2.0.0'
Bun.serve({ port: Number(process.env.PORT ?? 3000), fetch: () =>
  new Response(both ? '' : '<h1>The bakery</h1><p>Fresh bread every morning, baked in the old oven.</p>', { headers: { 'content-type': 'text/html' } }) })
`

test.skipIf(!(await sandboxAvailable(realCtx({ quiet: true }))))(
    'a page gone blank once both are together is asked about, with why',
    async () => {
        const app = await ready('bun', ...TWO, {
            files: { 'server.js': SERVER },
            sandboxed: true,
        })
        yesToAll(app)
        await pass(app)
        expect(app.online()).toEqual({ alpha: '1.0.0', beta: '2.0.0' })
        expect(await page(app.w, app.ids.alpha as string)).toMatchObject({
            state: 'ready',
            failure: { sentence: ENDINGS.looksDifferent.failure },
        })
    },
    120_000,
)

test('an update someone added to is asked about again', async () => {
    const app = await ready('npm', ...TWO)
    const { alpha, beta } = app.ids as { alpha: string; beta: string }
    const dir = app.w.kept()
    const { branch } = app.w.db
        .query('SELECT branch FROM findings WHERE id = ?')
        .get(beta) as { branch: string }
    git(dir, 'checkout', '-q', branch)
    writeFileSync(join(dir, 'theirs.txt'), 'theirs\n')
    git(dir, 'add', '.')
    git(dir, 'commit', '-qm', 'more')
    git(dir, 'checkout', '-q', 'main')
    press(app.w, alpha, 'approve')
    press(app.w, beta, 'approve')
    await pass(app)
    expect(app.online()).toEqual({ alpha: '1.2.0', beta: '1.0.0' })
    await pass(app)
    expect(app.online().beta).toBe('1.0.0')
})

test.each(['undo', 'reject'] as const)(
    'the yes is spent: after a %s, the update tried again waits for another',
    async (intent) => {
        const app = await ready('npm', ...TWO)
        const alpha = app.ids.alpha as string
        // More than was shown: it comes back, for the owner to say no to.
        if (intent === 'reject')
            app.registry.brings = { alpha: { extra: '3.0.0' } }
        yesToAll(app)
        await pass(app)
        app.registry.brings = {}
        press(app.w, alpha, intent)
        await pass(app)
        await pass(app)
        expect(app.online()).toEqual({ alpha: '1.0.0', beta: '2.0.0' })
        press(app.w, alpha, 'fix')
        await pass(app)
        expect(await page(app.w, alpha)).toMatchObject({ state: 'ready' })
        expect(app.online().alpha).toBe('1.0.0')
    },
)

test('one yes finishes its own app, and leaves the same updates of another alone', async () => {
    const app = await ready('npm', ...TWO)
    const { w } = app
    const repo = makeRepo({
        name: 'second',
        files: {
            ...BASE_FILES,
            '.maintain.toml': ASKS,
            ...filesOf(KINDS.npm, TWO[0]),
        },
        remote: true,
    })
    cleanups.push(() => repo.cleanup())
    const second = setMode(
        w.db,
        w.ctx,
        (await addApp(w.db, w.ctx, repo.path)).app,
        'auto',
    )
    await scan(w.db, w.ctx, [second], { detectors: w.detectors })
    const theirs = w.db
        .query<{ id: string }, [string]>(
            'SELECT id FROM findings WHERE app_id = ? ORDER BY subject',
        )
        .all(second.id)
        .map(({ id }) => id)
    for (const id of theirs) await attemptFix(w.env, id)
    const online = (): Record<string, string> =>
        KINDS.npm.read({
            'package.json': git(
                repo.remotePath as string,
                'show',
                'main:package.json',
            ),
        })
    yesToAll(app)
    press(w, theirs[0] as string, 'approve')
    await pass(app)
    expect(app.online()).toEqual(TWO[1])
    expect(online()).toEqual({ alpha: '1.2.0', beta: '1.0.0' })
    expect((await page(w, theirs[1] as string)).state).toBe('ready')
    press(w, theirs[1] as string, 'approve')
    await pass(app)
    expect(online()).toEqual(TWO[1])
})

test('a paused app still finishes what was said yes to', async () => {
    const app = await ready('npm', ...TWO)
    setPaused(app.w.db, app.w.ctx, app.w.app, true)
    yesToAll(app)
    await pass(app)
    expect(app.online()).toEqual(TWO[1])
})

test('a paused app puts nothing online that was not shown, even free to do everything', async () => {
    const app = await ready('npm', ...TWO, {
        config: '[verify]\ncommand = "sh test.sh"\n',
        mode: 'propose',
    })
    const { w, registry } = app
    const { alpha, beta } = app.ids as { alpha: string; beta: string }
    press(w, alpha, 'approve')
    await pass(app)
    registry.brings = { beta: { extra: '3.0.0' } }
    setPaused(w.db, w.ctx, setFreedom(w.db, w.ctx, w.app, 'everything'), true)
    press(w, beta, 'approve')
    await pass(app)
    await pass(app)
    expect(registry.ran).toHaveLength(1)
    expect(app.online()).toEqual({ alpha: '1.2.0', beta: '1.0.0' })
    expect((await page(w, beta)).state).toBe('planned')
    setPaused(w.db, w.ctx, w.app, false)
    await pass(app)
    expect(app.online()).toMatchObject({ beta: '2.0.0', extra: '3.0.0' })
})

test('dismissed from the command line while it is made again, it stays offline', async () => {
    const app = await ready('npm', ...TWO)
    const { w, registry } = app
    const { alpha, beta } = app.ids as { alpha: string; beta: string }
    press(w, alpha, 'approve')
    await pass(app)
    let said = ''
    registry.during = () => {
        said = cli(w.home, [
            'dismiss',
            beta,
            '--reason',
            'not now',
            '--for',
            '90d',
        ]).stdout
    }
    press(w, beta, 'approve')
    await pass(app)
    expect(app.online()).toEqual({ alpha: '1.2.0', beta: '1.0.0' })
    expect(said).toContain('is then dismissed')
    await pass(app)
    expect(registry.ran).toHaveLength(1)
    expect(await page(w, beta)).toMatchObject({
        state: 'refused',
        failure: null,
    })
    const kept = getFinding(w.db, beta)
    expect(kept?.dismissReason).toBe('not now')
    expect(kept?.dismissUntil).not.toBeNull()
})

test.each([
    ['its checks run and pass', 'checks', ok('[{"bucket":"pass"}]')],
    [
        'it clashes with what is online',
        'merge',
        fail('the merge commit cannot be cleanly created'),
    ],
] as const)(
    'a no said while %s is kept, and nothing goes online',
    async (_, moment, answer) => {
        const app = await ready('npm', ...TWO, {
            remote: true,
            files: {
                '.github/workflows/ci.yml':
                    'on: push\njobs:\n  check:\n    runs-on: ubuntu-latest\n    steps:\n      - run: sh test.sh\n',
            },
        })
        const { w, registry } = app
        const beta = app.ids.beta as string
        const hub = w.gh.handler
        w.gh.handler = (call) => {
            if (call.args[0] !== 'pr' || call.args[1] !== moment)
                return hub(call)
            press(w, beta, 'reject')
            return answer
        }
        press(w, beta, 'approve')
        for (const result of (await pass(app)).intents)
            giveUpIntent(w.env, result)
        w.gh.handler = hub
        await pass(app)
        await pass(app)
        expect(app.online()).toEqual(TWO[0])
        expect(registry.ran).toEqual([])
        expect(await page(w, beta)).toMatchObject({
            state: 'refused',
            failure: null,
        })
    },
)

test.each([
    ['refused', (w: World, id: string): void => void press(w, id, 'reject')],
    [
        'refused',
        (w: World, id: string): void => void cli(w.home, ['dismiss', id]),
    ],
    [
        'ready',
        (w: World, id: string): void =>
            void setIntent(w.db, id, null, { actor: 'user', now: w.clock.at }),
    ],
] as const)(
    'taken back while the pull request that clashes is closed, it stays offline: %s',
    async (state, takeBack) => {
        const app = await ready('npm', ...TWO, { remote: true })
        const { w, registry } = app
        const { alpha, beta } = app.ids as { alpha: string; beta: string }
        press(w, alpha, 'approve')
        await pass(app)
        const hub = w.gh.handler
        w.gh.handler = (call) => {
            if (call.args[0] === 'pr' && call.args[1] === 'close') {
                w.gh.handler = hub
                takeBack(w, beta)
            }
            return hub(call)
        }
        press(w, beta, 'approve')
        await pass(app)
        await pass(app)
        expect(w.gh.handler).toBe(hub)
        expect(registry.ran).toEqual([])
        expect(app.online()).toEqual({ alpha: '1.2.0', beta: '1.0.0' })
        expect(await page(w, beta)).toMatchObject({ state })
    },
)

const start = ({ w }: App): (() => Promise<void>) => {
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

test.each([
    ['working', false],
    ['paused', true],
])(
    'an app removed while its update is made again puts nothing online: %s',
    async (_, paused) => {
        const hold = join(tmpdir(), `one-yes-${randomUUID()}`)
        cleanups.push(() => {
            for (const file of [hold, `${hold}.seen`])
                rmSync(file, { force: true })
        })
        const app = await ready('npm', ...TWO, {
            files: {
                'test.sh': `if grep -q 1.2.0 package.json && grep -q 2.0.0 package.json; then touch "${hold}.seen"; while [ -f "${hold}" ]; do sleep 0.05; done; fi\necho " 3 pass"\n`,
            },
        })
        writeFileSync(hold, '')
        setPaused(app.w.db, app.w.ctx, app.w.app, paused)
        yesToAll(app)
        start(app)
        await until('it is checked again', () => existsSync(`${hold}.seen`))
        const removal = removeProject(asking(app.w), app.w.app.id)
        rmSync(hold)
        expect(await removal).toEqual({ removed: true })
        expect(app.online()).toEqual({ alpha: '1.0.0', beta: '2.0.0' })
    },
)

// Holds the update made again at its checks until `go`.
async function heldAtChecks(): Promise<App & { seen(): boolean; go(): void }> {
    const hold = join(tmpdir(), `one-yes-${randomUUID()}`)
    cleanups.push(() => {
        for (const file of [hold, `${hold}.seen`]) rmSync(file, { force: true })
    })
    const app = await ready('npm', ...TWO, {
        files: {
            'test.sh': `if grep -q 1.2.0 package.json && grep -q 2.0.0 package.json; then touch "${hold}.seen"; while [ -f "${hold}" ]; do sleep 0.05; done; fi\necho " 3 pass"\n`,
        },
    })
    writeFileSync(hold, '')
    return {
        ...app,
        seen: () => existsSync(`${hold}.seen`),
        go: () => rmSync(hold),
    }
}

test('an update made again under a yes can be stopped, and stays offline', async () => {
    const app = await heldAtChecks()
    const { w } = app
    const alpha = app.ids.alpha as string
    yesToAll(app)
    start(app)
    await until('it is checked again', app.seen)
    expect(await page(w, alpha)).toMatchObject({
        state: 'going-online',
        why: expect.stringContaining('so it is being done again.'),
        canStop: true,
        stopping: false,
    })
    await expect(actOnChange(asking(w), alpha, 'refuse', {})).rejects.toThrow(
        'Stop it first',
    )
    expect(await actOnChange(asking(w), alpha, 'stop', {})).toMatchObject({
        stopping: true,
    })
    app.go()
    await until(
        'it is stopped',
        async () => (await page(w, alpha)).state === 'refused',
    )
    expect(app.online()).toEqual({ alpha: '1.0.0', beta: '2.0.0' })
})

test('an update waiting to be made again under a yes is in line, and can be refused', async () => {
    const app = await heldAtChecks()
    const { w } = app
    const alpha = app.ids.alpha as string
    yesToAll(app)
    const stop = start(app)
    await until('it is checked again', app.seen)
    await stop()
    expect(await page(w, alpha)).toMatchObject({
        state: 'planned',
        canStop: false,
        next: expect.stringContaining('In line.'),
    })
    expect(await actOnChange(asking(w), alpha, 'refuse', {})).toMatchObject({
        state: 'refused',
    })
    app.go()
    await pass(app)
    expect(app.online()).toEqual({ alpha: '1.0.0', beta: '2.0.0' })
})

test('settings that cannot be read end the yes to an update to make again, with why', async () => {
    const app = await ready('npm', ...TWO)
    const { w } = app
    const { alpha, beta } = app.ids as { alpha: string; beta: string }
    press(w, alpha, 'approve')
    await pass(app)
    // Spoiled once the yes has been taken, as the update is about to be made again.
    const ctx: typeof w.ctx = {
        ...w.ctx,
        async readFile(path) {
            return (
                    path.endsWith('/.maintain.toml')
                        && getFinding(w.db, beta)?.intent === 'fix'
                ) ?
                    'surprise = 1\n'
                :   w.ctx.readFile(path)
        },
    }
    press(w, beta, 'approve')
    await processQueue(ctx, w.env)
    expect(await changeOf({ ...asking(w), ctx }, beta)).toMatchObject({
        state: 'planned',
        next: 'In line. It starts once the settings file of the app can be read.',
        failure: { sentence: ENDINGS.settings.failure },
    })
    await pass(app)
    expect(app.online()).toEqual({ alpha: '1.2.0', beta: '1.0.0' })
    expect(await page(w, beta)).toMatchObject({ state: 'ready' })
})

test('a yes outlives a stop while the update is made again, and the page says where it is', async () => {
    const app = await heldAtChecks()
    const alpha = app.ids.alpha as string
    yesToAll(app)
    const stop = start(app)
    await until('it is checked again', app.seen)
    expect(await page(app.w, alpha)).toMatchObject({
        state: 'going-online',
        failure: null,
    })
    expect(JSON.stringify(await homeOf(asking(app.w)))).toContain(
        '"step":"online"',
    )
    await stop()
    expect(app.online().alpha).toBe('1.0.0')
    expect(await page(app.w, alpha)).toMatchObject({
        state: 'planned',
        failure: null,
    })
    app.go()
    start(app)
    await until(
        'it is online',
        async () => (await page(app.w, alpha)).state === 'online',
    )
    expect(app.online()).toEqual(TWO[1])
})

test('an update left half made by a closed terminal is made again while the program runs', async () => {
    const app = await ready('npm', ...TWO)
    const { w } = app
    const { alpha, beta } = app.ids as { alpha: string; beta: string }
    const shown = shownOf(w.db, alpha) as Shown
    start(app)
    press(w, beta, 'approve')
    await until(
        'the other one is online',
        async () => (await page(w, beta)).state === 'online',
    )
    w.db.transaction(() => {
        const by = { actor: 'runner', now: w.clock.at } as const
        transition(w.db, alpha, 'open', by)
        transition(w.db, alpha, 'queued', by)
        transition(w.db, alpha, 'fixing', by)
        keepYes(w.db, alpha, shown)
        const attempt = insertAttempt(w.db, {
            findingId: alpha,
            how: 'recipe',
            startedAt: w.clock.at.toISOString(),
        })
        recordEvent(w.db, {
            ts: w.clock.at.toISOString(),
            appId: w.app.id,
            findingId: alpha,
            actor: 'runner',
            action: 'fix_started',
            detail: { attempt, intent: 'fix' },
        })
    })()
    await until(
        'it is settled',
        async () => (await page(w, alpha)).state === 'online',
    )
})

test.each([
    ['sent as it was', false, false],
    ['sent on top of a newer version', true, false],
    ['merged on GitHub', false, true],
])(
    'a program stopped before it recorded what it sent still offers to undo it: %s',
    async (_, moved, remote) => {
        const app = await ready('npm', ...TWO, { remote })
        const { w } = app
        const beta = app.ids.beta as string
        if (moved) elsewhere(app, { 'other.txt': 'theirs\n' })
        press(w, beta, 'approve')
        const cut: typeof w.ctx = {
            ...w.ctx,
            exec(...call) {
                if (app.online().beta === '2.0.0') throw new Error('stopped')
                return w.ctx.exec(...call)
            },
        }
        await processQueue(cut, { ...w.env })
        expect(app.online().beta).toBe('2.0.0')
        expect(getFinding(w.db, beta)?.state).toBe('proposed')
        await pass(app)
        expect(await page(w, beta)).toMatchObject({
            state: 'online',
            canUndo: true,
        })
        press(w, beta, 'undo')
        await pass(app)
        expect(app.online().beta).toBe('1.0.0')
    },
)

test('a program stopped as it sends an update made again under a yes still offers to undo it', async () => {
    const app = await ready('npm', ...TWO)
    const { w } = app
    const { alpha, beta } = app.ids as { alpha: string; beta: string }
    press(w, alpha, 'approve')
    await pass(app)
    press(w, beta, 'approve')
    let isCut = false
    const cut: typeof w.ctx = {
        ...w.ctx,
        exec(...call) {
            if (app.online().beta !== '2.0.0') return w.ctx.exec(...call)
            isCut = true
            return new Promise(() => {})
        },
    }
    void processQueue(cut, { ...w.env })
    await until('it is sent', () => isCut)
    rmSync(join(w.env.home, 'work', `${w.app.id}.lock`))
    recoverInterrupted(w.env)
    await w.scanAll()
    await pass(app)
    expect(await page(w, beta)).toMatchObject({
        state: 'online',
        canUndo: true,
    })
})

test('a big update made anew says so, and is not part of the yes to all', async () => {
    const app = await ready('npm', ...TWO, {
        config: '[verify]\ncommand = "sh test.sh"\n',
        mode: 'propose',
    })
    const { w, registry } = app
    const beta = app.ids.beta as string
    const { branch } = getFinding(w.db, beta) as { branch: string }
    git(w.kept(), 'branch', '-D', branch)
    registry.brings = { beta: { extra: '3.0.0' } }
    setFreedom(w.db, w.ctx, w.app, 'small')
    press(w, beta, 'approve')
    await pass(app)
    await pass(app)
    expect(app.online().beta).toBe('1.0.0')
    const { needsYou } = await homeOf(asking(w))
    expect(needsYou.find(({ changeId }) => changeId === beta)).toMatchObject({
        type: 'ready',
        madeAnew: true,
        same: [],
        why: expect.stringContaining(REDO.gone),
    })
    expect(actTogether(asking(w), { ids: [beta] })).toMatchObject({ done: 0 })
})
