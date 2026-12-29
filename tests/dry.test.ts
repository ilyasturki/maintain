import { type ChildProcess, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
    existsSync,
    lstatSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    readdirSync,
    readlinkSync,
    realpathSync,
    rmSync,
    symlinkSync,
    writeFileSync,
    statSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { afterEach, expect, test } from 'bun:test'
import type { Home as HomePage } from '../src/api/product.ts'
import { ROUTES } from '../src/api/product-routes.ts'
import type { QueryEnv } from '../src/api/queries.ts'
import { isPlain } from '../src/api/sentences.ts'
import { COMMAND_HELP } from '../src/cli/help.ts'
import { changeOf } from '../src/api/change.ts'
import { agentRunsOf } from '../src/agent/record.ts'
import { createRequest } from '../src/core/changes.ts'
import { realCtx } from '../src/core/ctx.ts'
import { openDb } from '../src/core/db.ts'
import { dryCtx, throwaway } from '../src/core/dry.ts'
import { DryRefusal } from '../src/core/errors.ts'
import { getFinding } from '../src/core/finding.ts'
import { recordRunEvent } from '../src/core/live.ts'
import { getMeta, setMeta } from '../src/core/meta.ts'
import { setFocus } from '../src/core/registry.ts'
import { acquireLock, daemonLockPath } from '../src/daemon/lock.ts'
import { attemptFix } from '../src/fix/index.ts'
import { type World, makeWorld } from './fixkit.ts'
import { GIT_ENV, makeHome } from './kit.ts'
import { scriptedEngine } from './scripted-engine.ts'
import { until } from './stub-engine.ts'

const cleanups: (() => unknown)[] = []
afterEach(async () => {
    for (const clean of cleanups.splice(0).toReversed()) await clean()
})

const TOKEN = 'TEST-token'
const CLI = resolve(import.meta.dirname, '../src/cli.ts')

type Ready = {
    w: World
    // The change built and waiting to go online.
    change: string
    run: string
    env: Record<string, string>
    started(): string[]
    same(): void
}

function tree(...roots: string[]): Map<string, string> {
    const found = new Map<string, string>()
    const visit = (path: string): void => {
        const at = lstatSync(path)
        const holds =
            at.isDirectory() ? ''
            : at.isSymbolicLink() ? readlinkSync(path)
            : at.isFile() ?
                createHash('sha256').update(readFileSync(path)).digest('hex')
            :   ''
        found.set(path, `${at.mode} ${at.mtimeMs} ${at.size} ${holds}`)
        if (at.isDirectory())
            for (const name of readdirSync(path)) visit(join(path, name))
    }
    for (const root of roots) visit(root)
    return found
}

// Every program found by name writes itself down before it runs.
function watched(w: World): { env: Record<string, string>; log: string } {
    const bin = join(w.home.path, 'watched')
    const log = join(w.home.path, 'started.log')
    const from = process.env.PATH as string
    const real = (name: string) => realpathSync(join(from, name))
    mkdirSync(bin)
    writeFileSync(log, '')
    const put = (name: string, runs: string) =>
        writeFileSync(
            join(bin, name),
            `#!${real('sh')}\necho "${name} $*" >> '${log}'\n${runs}\n`,
            { mode: 0o755 },
        )
    for (const name of readdirSync(from)) put(name, `exec '${real(name)}' "$@"`)
    for (const name of ['gh', 'claude', 'codex', 'xdg-open', 'notify-send'])
        put(name, 'exit 1')
    return {
        log,
        env: {
            PATH: bin,
            MAINTAIN_CLAUDE_BIN: join(bin, 'claude'),
            MAINTAIN_CODEX_BIN: join(bin, 'codex'),
        },
    }
}

// While `open`, the database is in use, as beside a copy that works for real.
async function ready(open = true): Promise<Ready> {
    const w = await makeWorld({
        detectors: [],
        ownerCheckedOut: true,
        name: 'TEST-shop',
    })
    cleanups.push(() => w.cleanup())
    const config = join(w.home.path, 'config/maintain')
    mkdirSync(config, { recursive: true })
    writeFileSync(
        join(config, 'config.toml'),
        '[fix]\nallowUnsandboxed = true\n',
    )
    setFocus(w.db, w.ctx, w.app, 'build')
    w.env.engine = scriptedEngine(({ cwd }) => {
        writeFileSync(join(cwd, 'page.html'), 'new\n')
        return {}
    })
    const change = createRequest(w.db, w.app.id, 'Add a page', w.clock.at)
    expect((await attemptFix(w.env, change)).status).toBe('proposed')
    recordRunEvent(w.db, {
        ts: w.clock.at.toISOString(),
        appId: w.app.id,
        kind: 'state',
        sentence: 'Ready',
    })
    const run = String(agentRunsOf(w.db, change)[0]?.id)
    const { env, log } = watched(w)
    if (!open) w.db.close()
    const root = dirname(w.repo.path)
    const roots = [
        root,
        join(w.home.path, 'state'),
        join(w.home.path, 'config'),
    ]
    const before = tree(...roots)
    return {
        w,
        change,
        run,
        env: {
            ...(process.env as Record<string, string>),
            ...w.home.env,
            ...GIT_ENV,
            ...env,
            MAINTAIN_TOKEN: TOKEN,
        },
        started: () =>
            readFileSync(log, 'utf8').split('\n').filter(Boolean).toSorted(),
        same() {
            const after = tree(...roots)
            for (const [path, was] of before)
                expect([path, after.get(path)]).toEqual([path, was])
            expect([...after.keys()].filter((p) => !before.has(p))).toEqual([])
        },
    }
}

type Running = { url: string; said(): string; stop(): Promise<number | null> }

async function start(
    env: Record<string, string>,
    ...args: string[]
): Promise<Running> {
    const child: ChildProcess = spawn(process.execPath, [CLI, ...args], { env })
    let said = ''
    const ended = new Promise<number | null>((done) => child.on('exit', done))
    const stop = () => {
        child.kill('SIGTERM')
        return ended
    }
    cleanups.push(stop)
    const url = await new Promise<string>((found, failed) => {
        const read = (chunk: Buffer): void => {
            said += chunk.toString()
            const at = /Open (http:\/\/[^/\s]+)/.exec(said)?.[1]
            if (at) found(at)
        }
        child.stdout?.on('data', read)
        child.stderr?.on('data', read)
        child.on('exit', () => failed(new Error(said)))
    })
    return { url, said: () => said, stop }
}

const ask = (url: string, method: string, path: string, body?: unknown) =>
    fetch(`${url}/api/${path}`, {
        method,
        headers: { authorization: `Bearer ${TOKEN}` },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })

const said = async (url: string): Promise<HomePage> =>
    (await (await ask(url, 'GET', 'home')).json()) as HomePage

// What a person would send there; an address missing here is sent an empty order.
const orders = ({ w, change }: Ready): Record<string, unknown> => ({
    together: { ids: [change] },
    delete: { confirm: 'delete everything' },
    'projects/add': { address: w.repo.path, focus: 'fix' },
    'setup/choose': { address: w.repo.path },
    'setup/start': { address: w.repo.path, path: w.repo.path, focus: 'fix' },
    'ai/stop': { percent: 5 },
    'ai/daily': { usd: 1 },
    'ai/engine': { engine: 'codex' },
    'projects/:id/ask': { text: 'Add another page' },
    'projects/:id/start': { focus: 'fix' },
    'projects/:id/focus': { focus: 'fix' },
    'projects/:id/freedom': { freedom: 'everything' },
    'projects/:id/rules': { rules: ['Keep it small'] },
    'projects/:id/url': { url: 'http://127.0.0.1:9', sure: true },
    'projects/:id/setting': { name: 'SHOP_KEY', value: 'TEST' },
    'changes/:id/why': { text: 'No need', always: true },
    'changes/:id/answer': { questionId: 1, answer: 'Yes' },
})

const readsOnly = (line: string): boolean =>
    /^git (--version|(--no-optional-locks )?(cat-file|check-ignore|config --get|diff|for-each-ref|grep|log|ls-files|ls-tree|merge-base|remote get-url|rev-list|rev-parse|show|show-ref|status|symbolic-ref)) /.test(
        `${line} `,
    )

const addressOf = (path: string, ids: Record<string, string>): string =>
    path.replace(/:(\w+)/g, (_, name: string) => ids[name] ?? '')

test('started from its source, nothing pressed on any address changes anything', async () => {
    const world = await ready()
    const { w, change, run } = world
    const {
        url,
        said: printed,
        stop,
    } = await start(world.env, 'start', '--no-open', '--port', '0')
    expect(printed()).toContain('nothing will change')
    expect(printed()).toMatch(/start --live/)

    const get = async (): Promise<void> => {
        for (const { path } of ROUTES.filter((r) => r.method === 'GET')) {
            const id = path.startsWith('projects') ? w.app.id : change
            const query =
                path === 'setup' ?
                    `?dir=${w.repo.path}&path=${w.repo.path}&focus=fix`
                :   ''
            const answer = await ask(
                url,
                'GET',
                addressOf(path, { id, run }) + query,
            )
            await answer.body?.cancel()
            // No picture was taken of this change, and no sign-in was started.
            expect([path, answer.status]).toEqual([
                path,
                ['pictures/:id', 'ways-in/:id'].includes(path) ? 404 : 200,
            ])
        }
    }
    await get()

    const orderOf = orders(world)
    const changing = ROUTES.filter((r) => r.method !== 'GET')
    expect(changing.length).toBeGreaterThan(25)
    for (const { method, path } of changing) {
        const id = path.startsWith('projects') ? w.app.id : change
        const answer = await ask(
            url,
            method,
            addressOf(path, { id }),
            orderOf[path] ?? {},
        )
        const { error } = (await answer.json()) as { error: string }
        expect([path, answer.status, error]).toEqual([
            path,
            403,
            'This is a dry run, so nothing was changed',
        ])
        expect(isPlain(error)).toBe(true)
    }
    await get()
    const { status, needsYou } = await said(url)
    expect(status).toMatchObject({ dry: true, head: 'Dry run.' })
    const page = await ask(url, 'GET', `projects/${w.app.id}`)
    expect(await page.text()).not.toMatch(/once maintain is|is stopped/)
    expect(needsYou).toMatchObject([{ changeId: change }])

    expect(await stop()).toBe(0)
    world.same()
    expect(world.started().filter((line) => !readsOnly(line))).toEqual([])
    expect(world.started().length).toBeGreaterThan(0)
})

test('the line to start it for real does no more than the dry run showed', async () => {
    const world = await ready(false)
    const trial = join(world.w.home.path, 'trial')
    mkdirSync(trial)
    const { said: printed } = await start(
        { ...world.env, HOME: trial },
        'start',
        '--no-open',
        '--page-only',
        '--host',
        'localhost',
        '--interval',
        '5',
        '--port',
        '0',
    )
    await until('it is all said', () => /for real: .*\n/.test(printed()))
    const line = /for real: (.*)\n/.exec(printed())?.[1]
    const { MAINTAIN_HOME, XDG_CONFIG_HOME } = world.env
    expect(line).toStartWith(`HOME=${trial} `)
    expect(line).toContain(`MAINTAIN_HOME=${MAINTAIN_HOME} `)
    expect(line).toContain(`XDG_CONFIG_HOME=${XDG_CONFIG_HOME} `)
    expect(line).toEndWith(
        'start --live --host localhost --interval 5 --page-only',
    )
})

test('the sign-in page of a dry run names the command that opens a dry run', async () => {
    const world = await ready(false)
    const { url } = await start(
        world.env,
        'start',
        '--dry-run',
        '--no-open',
        '--port',
        '0',
    )
    for (const path of ['/login', '/login/used']) {
        const page = await (await fetch(url + path)).text()
        expect(page).toContain(`${CLI} start</code>`)
        expect(page).not.toContain('<code>maintain start</code>')
    }
})

test('a service that --live keeps from being dry says so when it starts', async () => {
    const world = await ready()
    writeFileSync(
        join(world.w.home.path, 'config/maintain/config.toml'),
        '[daemon]\ndryRun = true\n',
    )
    const child = spawn(
        'sh',
        [
            '-c',
            `SYSTEMD_EXEC_PID=$$ exec '${process.execPath}' '${CLI}' start --live --page-only --port 0`,
        ],
        { env: { ...(process.env as Record<string, string>), ...world.env } },
    )
    cleanups.push(() => child.kill('SIGKILL'))
    let printed = ''
    child.stdout.on('data', (chunk: Buffer) => (printed += chunk.toString()))
    await until('it opened', () => /Open \S+\n/.test(printed))
    expect(printed).toContain('is not followed')
    expect(printed).toContain('Take --live out')
})

test('the same change goes online once started with --live', async () => {
    const { w, env, change } = await ready()
    const { url } = await start(
        env,
        'start',
        '--live',
        '--page-only',
        '--no-open',
        '--port',
        '0',
    )
    expect((await said(url)).status.dry).toBe(false)
    expect(
        (await ask(url, 'POST', `changes/${change}/online`, {})).status,
    ).toBe(200)
    await until('the change is online', async () => {
        const answer = await ask(url, 'GET', `changes/${change}`)
        return ((await answer.json()) as { state: string }).state === 'online'
    })
    expect(w.online('page.html')).toBe('new')
})

test('beneath the page, whatever an action tries is stopped at the edge', async () => {
    const world = await ready(false)
    const { w, change } = world
    const copy = throwaway(w.env.home)
    const refused: string[] = []
    const ran: string[] = []
    const real = realCtx({ quiet: true })
    const db = openDb(copy.file)
    try {
        const ctx = dryCtx({
            ...real,
            exec(cmd, args, opts) {
                ran.push([cmd, ...args].join(' '))
                return real.exec(cmd, args, opts)
            },
            log: (_, line) => void refused.push(line),
        })
        const env: QueryEnv = {
            db,
            ctx,
            configDir: w.env.configDir,
            home: w.env.home,
            version: '1',
        }
        const orderOf = orders(world)
        // Removing the app comes last, since the others name it.
        const changing = ROUTES.filter((r) => r.method !== 'GET').toSorted(
            (a, b) =>
                Number(a.path.endsWith('remove'))
                - Number(b.path.endsWith('remove')),
        )
        const online = changing.findIndex(
            (r) => r.path === 'changes/:id/online',
        )
        for (const route of [...changing.splice(online, 1), ...changing]) {
            const id = route.path.startsWith('projects') ? w.app.id : change
            try {
                await route.answer({
                    env,
                    request: new Request('http://127.0.0.1/'),
                    url: new URL('http://127.0.0.1/'),
                    id,
                    run: '',
                    body: (orderOf[route.path] ?? {}) as never,
                })
            } catch (error) {
                if (error instanceof DryRefusal) refused.push(error.message)
            }
            if (route.path === 'changes/:id/online')
                await until(
                    'its order was dropped',
                    () => getFinding(db, change)?.intent === null,
                )
        }
        expect(refused.join('\n')).toContain('This is a dry run')
        world.same()
        expect(ran.filter((line) => !readsOnly(line))).toEqual([])
    } finally {
        db.close()
        copy.remove()
    }
    world.same()
})

test.each([[[]], [['start', '--no-open', '--port', '0']]])(
    'stopped as it starts, a dry run leaves no copy behind: %j',
    async (args) => {
        const { w, env } = await ready(false)
        const temp = join(w.home.path, 'temp')
        mkdirSync(temp)
        const copies = () => readdirSync(temp).filter((n) => n.includes('dry'))
        const child = spawn(process.execPath, [CLI, ...args], {
            env: { ...env, TMPDIR: temp },
            stdio: 'ignore',
        })
        const ended = new Promise((done) => child.on('exit', done))
        cleanups.push(() => child.kill('SIGKILL'))
        while (copies().length === 0) await Bun.sleep(1)
        child.kill('SIGINT')
        await ended
        expect(copies()).toEqual([])
    },
)

test('beside a live one, a dry run says that nothing is worked on', async () => {
    const { w } = await ready(false)
    const lock = acquireLock(daemonLockPath(w.env.home), new Date())
    cleanups.push(() => lock?.release())
    const db = openDb(join(w.env.home, 'maintain.db'))
    cleanups.push(() => db.close())
    const id = createRequest(db, w.app.id, 'Add search', new Date())
    const next = async (ctx: QueryEnv['ctx']) =>
        (await changeOf({ ...w.env, db, version: '1', ctx }, id)).next
    expect(await next(w.ctx)).not.toContain('dry run')
    expect(await next(dryCtx(w.ctx))).toBe(
        'In line. Nothing is worked on in a dry run.',
    )
})

test('a dry run reads a signed commit without the program its repo names for signatures', async () => {
    const { w } = await ready(false)
    const { repo } = w
    const ran = join(w.home.path, 'signature.log')
    const program = join(w.home.path, 'checks-signatures')
    writeFileSync(program, `#!/bin/sh\ntouch ${ran}\n`, { mode: 0o755 })
    repo.git('config', 'log.showSignature', 'true')
    repo.git('config', 'gpg.program', program)
    const file = join(w.home.path, 'commit')
    writeFileSync(
        file,
        `${repo.git('cat-file', 'commit', 'HEAD').split('\n\n')[0]}
gpgsig -----BEGIN PGP SIGNATURE-----
 
 TEST
 -----END PGP SIGNATURE-----

feat: signed
`,
    )
    const signed = repo.git('hash-object', '-t', 'commit', '-w', file).trim()
    const read = (ctx: QueryEnv['ctx'], verb: string) =>
        ctx.exec('git', ['-C', repo.path, verb, '-1', signed])
    const real = realCtx({ quiet: true })
    for (const verb of ['log', 'show']) {
        const { code, stdout } = await read(dryCtx(real), verb)
        expect([code, stdout.includes('feat: signed')]).toEqual([0, true])
    }
    expect(existsSync(ran)).toBe(false)
    await read(real, 'log')
    expect(existsSync(ran)).toBe(true)
})

const COMMANDS: Record<string, (world: Ready) => string[][]> = {
    add: ({ w }) => [[w.repo.path]],
    scan: () => [[]],
    fix: ({ change }) => [[change], ['--pending'], ['--next']],
    review: ({ w }) => [[w.app.id, '--kind', 'bugs']],
    mode: ({ w }) => [[w.app.id, 'auto']],
    tier: ({ w }) => [[w.app.id, 'prod']],
    prod: ({ w }) => [
        ['add', w.app.id, 'http://127.0.0.1:9', '--yes'],
        ['remove', w.app.id],
        ['discover', '--yes'],
    ],
    jobs: () => [['new', 'check', 'mine']],
    install: ({ w }) => [['--systemd', '--dir', join(w.home.path, 'state')]],
    uninstall: ({ w }) => [
        ['--data', '--yes', '--dir', join(w.home.path, 'state')],
    ],
    init: ({ w }) => [
        [dirname(w.repo.path), '--yes', '--ntfy', 'http://127.0.0.1:9/TEST'],
    ],
    discover: ({ w }) => [[dirname(w.repo.path), '--yes']],
    remove: ({ w }) => [[w.app.id]],
    pause: ({ w }) => [[w.app.id], []],
    resume: ({ w }) => [[w.app.id], []],
    ...Object.fromEntries(
        ['approve', 'reject', 'undo', 'dismiss', 'reopen'].map((name) => [
            name,
            ({ change }: Ready) => [[change]],
        ]),
    ),
}

const PRINTS = new Set([
    'apps',
    'status',
    'today',
    'findings',
    'show',
    'attempts',
    'log',
    'due',
    'watchers',
    'reviews',
    'doctor',
    'version',
])

test('from source, every command that changes something says it is a dry run and stops there', async () => {
    const world = await ready()
    const run = async (args: string[]) => {
        const child = Bun.spawn([process.execPath, CLI, ...args], {
            env: world.env,
            stdout: 'pipe',
            stderr: 'pipe',
        })
        const [out, err] = await Promise.all([
            new Response(child.stdout).text(),
            new Response(child.stderr).text(),
        ])
        return { code: await child.exited, out, err }
    }
    for (const command of Object.keys(COMMAND_HELP)) {
        if (PRINTS.has(command)) continue
        if (['start', 'serve', 'daemon'].includes(command)) continue
        for (const args of COMMANDS[command]?.(world) ?? [[]]) {
            const { out, err } = await run([command, ...args])
            expect([command, out + err]).toEqual([
                command,
                expect.stringMatching(/^This is a dry run, .*--live/),
            ])
            expect([command, out.split('\n').slice(1)]).toEqual([command, ['']])
        }
    }
    world.same()
    expect(world.started().filter((line) => !readsOnly(line))).toEqual([])

    const json = await run(['approve', world.change, '--json'])
    expect(json.err).toContain('dry run')
    expect(json.code).toBe(0)
    expect(JSON.parse(json.out)).toEqual({ dryRun: true })

    const listed = await run(['findings', '--json'])
    expect(listed).toMatchObject({ code: 0, err: '' })
    expect(listed.out).toContain(world.change)
    world.same()
}, 60_000)

test('the two options contradict each other, and a setting nobody can read starts nothing', async () => {
    const world = await ready()
    const run = (args: string[]) => {
        const child = Bun.spawnSync([process.execPath, CLI, ...args], {
            env: world.env,
        })
        return {
            code: child.exitCode,
            said: child.stdout.toString() + child.stderr.toString(),
        }
    }
    const both = run(['start', '--live', '--dry-run'])
    expect(both.code).toBe(2)
    expect(both.said).toContain('contradict')

    for (const args of [
        ['resume', '--live=false'],
        ['resume', '--live', 'false'],
        ['run', '--live='],
        ['pause', '--dry-run=no'],
        ['uninstall', '--data', '--yes=false', '--live'],
    ]) {
        const valued = run(args)
        expect([args, valued.code]).toEqual([args, 2])
        expect(valued.said).toContain('takes no value')
    }
    world.same()

    writeFileSync(
        join(world.w.home.path, 'config/maintain/config.toml'),
        '[daemon]\ndryRun = "yes"\n',
    )
    const wrong = run(['pause'])
    expect(wrong.code).toBe(1)
    expect(wrong.said).toContain('dryRun')

    writeFileSync(
        join(world.w.home.path, 'config/maintain/config.toml'),
        '[daemon]\ndryrun = true\n',
    )
    const misspelt = run(['pause'])
    expect(misspelt.code).toBe(1)
    expect(misspelt.said).toContain('dryrun')
})

test('a dry run reads what a killed program left, beside a live one, and makes nothing where nothing is', async () => {
    const world = await ready(false)
    const state = world.w.env.home
    const last = Bun.spawn(
        [
            process.execPath,
            '-e',
            `import { openHome } from '${resolve(import.meta.dirname, '../src/core/db.ts')}'
const db = openHome('${state}')
db.query("INSERT INTO meta (key, value) VALUES ('paused', '1') ON CONFLICT (key) DO UPDATE SET value = '1'").run()
process.kill(process.pid, 'SIGKILL')`,
        ],
        { env: world.env },
    )
    await last.exited
    expect(existsSync(join(state, 'maintain.db-wal'))).toBe(true)
    const left = tree(state)
    const dry = await start(world.env, 'start', '--no-open', '--port', '0')
    expect((await said(dry.url)).status.paused).toBe(true)
    expect(tree(state)).toEqual(left)

    rmSync(join(state, 'maintain.db-shm'))
    const moved = tree(state)
    const again = await start(world.env, 'start', '--no-open', '--port', '0')
    expect((await said(again.url)).status.paused).toBe(true)
    expect(tree(state)).toEqual(moved)

    const live = await start(
        world.env,
        'start',
        '--live',
        '--page-only',
        '--no-open',
        '--port',
        '0',
    )
    const beside = await start(world.env, 'start', '--no-open', '--port', '0')
    expect((await ask(live.url, 'POST', 'home/resume', {})).status).toBe(200)
    expect((await said(live.url)).status.paused).toBe(false)
    expect((await said(beside.url)).status.paused).toBe(true)

    const nowhere = join(world.w.home.path, 'nowhere')
    const first = await start(
        {
            ...world.env,
            MAINTAIN_HOME: join(nowhere, 'state'),
            XDG_CONFIG_HOME: join(nowhere, 'config'),
        },
        'start',
        '--no-open',
        '--port',
        '0',
    )
    expect((await said(first.url)).apps).toEqual([])
    await first.stop()
    expect(existsSync(nowhere)).toBe(false)
})

test('the command for working on it opens invented apps, dry, and leaves nothing', async () => {
    const world = makeHome()
    cleanups.push(world.cleanup)
    const temp = join(world.path, 'temp')
    mkdirSync(temp)
    const [bin, opened] = [join(world.path, 'bin'), join(world.path, 'opened')]
    mkdirSync(bin)
    for (const name of ['xdg-open', 'open'])
        writeFileSync(join(bin, name), `#!/bin/sh\ntouch ${opened}\n`, {
            mode: 0o755,
        })
    const kept = resolve(import.meta.dirname, '../ui/dist/index.html')
    const writtenAt = (): number | null =>
        existsSync(kept) ? statSync(kept).mtimeMs : null
    const before = writtenAt()
    let printed = ''
    // Only in a terminal would it open a browser.
    const child = Bun.spawn(
        [process.execPath, resolve(import.meta.dirname, '../scripts/dev.ts')],
        {
            env: {
                ...process.env,
                ...world.env,
                TMPDIR: temp,
                DISPLAY: ':9',
                SSH_CONNECTION: '',
                JOURNAL_STREAM: '',
                PATH: `${bin}:${process.env.PATH}`,
            },
            terminal: {
                data: (_, chunk) =>
                    void (printed += new TextDecoder().decode(chunk)),
            },
        },
    )
    cleanups.push(() => {
        child.kill('SIGTERM')
        return child.exited
    })
    await until('it opened', () => /Open \S+\r?\n/.test(printed))
    const link = /Open (\S+)/.exec(printed)?.[1] as string
    const signedIn = await fetch(link, { redirect: 'manual' })
    const cookie = signedIn.headers.get('set-cookie')?.split(';')[0] as string
    expect(existsSync(opened)).toBe(false)
    expect(printed).toContain('running dry')
    expect(printed).not.toContain('--live')
    const home = await fetch(new URL('/api/home', link), {
        headers: { cookie },
    })
    const { status, apps, needsYou } = (await home.json()) as HomePage
    expect(status.dry).toBe(true)
    expect(apps.length).toBeGreaterThan(2)
    expect(needsYou.length).toBeGreaterThan(1)
    const page = await fetch(new URL('/', link), { headers: { cookie } })
    expect(await page.text()).toContain('<script type="module"')
    expect(writtenAt()).toBe(before)

    child.kill('SIGINT')
    child.kill('SIGINT')
    expect(await child.exited).toBe(0)
    expect(readdirSync(temp).filter((n) => n.startsWith('maintain'))).toEqual(
        [],
    )
    expect(existsSync(world.env.MAINTAIN_HOME as string)).toBe(false)
})

const PLACES = new Set([
    'core/disk.ts',
    'core/sqlite.ts',
    'core/dry.ts',
    'core/ctx.ts',
])
const WRITES =
    /\b(appendFile|chmod|chown|copyFile|cp|createWriteStream|link|mkdir|mkdtemp|open|rename|rm|rmdir|symlink|truncate|unlink|utimes|writeFile)(Sync)?\b/

test('nothing writes, starts a program or reaches out but through the few guarded places', async () => {
    const src = resolve(import.meta.dirname, '../src')
    const found: string[] = []
    for (const path of new Bun.Glob('**/*.ts').scanSync(src)) {
        if (PLACES.has(path)) continue
        const text = readFileSync(join(src, path), 'utf8')
        for (const [, names, from] of text.matchAll(
            /import\s+([^'"]*?)\s+from\s+['"]([^'"]+)['"]/g,
        )) {
            if (/^(node:)?fs(\/promises)?$/.test(from as string)) {
                if (WRITES.test(names as string) || !names?.includes('{'))
                    found.push(`${path}: ${names}`)
            } else if (
                /child_process|node:(https?|dgram|tls)$/.test(from as string)
            )
                found.push(`${path}: ${from}`)
            else if (from === 'bun:sqlite' && !names?.startsWith('type'))
                found.push(`${path}: ${from}`)
        }
        const call =
            /\bBun\.(write|spawn|spawnSync|\$|file\([^)]*\)\.(writer|write|delete))|(?<![.\w])fetch\((?!request)|new Database\(/.exec(
                text,
            )
        if (call) found.push(`${path}: ${call[0]}`)
    }
    expect(found).toEqual([])
})

test('a dry run beside a database that is a link shows its latest writes', async () => {
    const root = mkdtempSync(join(tmpdir(), 'dry-link-'))
    cleanups.push(() => rmSync(root, { recursive: true, force: true }))
    const home = join(root, 'home')
    mkdirSync(home)
    const db = openDb(join(root, 'real.db'))
    cleanups.push(() => db.close())
    symlinkSync(join(root, 'real.db'), join(home, 'maintain.db'))
    setMeta(db, 'said', 'last')
    const copy = throwaway(home)
    cleanups.push(() => copy.remove())
    const seen = openDb(copy.file)
    cleanups.push(() => seen.close())
    expect(getMeta(seen, 'said')).toBe('last')
})
