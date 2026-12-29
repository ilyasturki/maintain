import { spawn } from 'node:child_process'
import {
    existsSync,
    mkdirSync,
    readFileSync,
    readdirSync,
    writeFileSync,
} from 'node:fs'
import { join, resolve } from 'node:path'
import { afterEach, expect, test } from 'bun:test'
import type { Change, Home } from '../src/api/product.ts'
import type { CliIo } from '../src/cli/run.ts'
import { addressOf } from '../src/cli/start.ts'
import { signInCommand, startCommand } from '../src/cli/unit.ts'
import { realCtx } from '../src/core/ctx.ts'
import { sandboxAvailable } from '../src/fix/sandbox.ts'
import { type Home as Folder, GIT_ENV, cli, makeHome } from './kit.ts'
import { layOut, triedApp } from './world.ts'

const cleanups: (() => unknown)[] = []
afterEach(async () => {
    for (const clean of cleanups.splice(0).toReversed()) await clean()
})

type Running = {
    address: string
    output(): string
    stop(signal?: NodeJS.Signals): Promise<number>
}

async function start(home: Folder, ...args: string[]): Promise<Running> {
    const child = spawn(
        'bun',
        [
            resolve(import.meta.dirname, '../src/cli.ts'),
            ...args,
            '--live',
            '--port',
            '0',
        ],
        { env: { ...process.env, ...home.env, ...GIT_ENV } },
    )
    let output = ''
    const ended = new Promise<number>((done) =>
        child.on('exit', (code) => done(code ?? -1)),
    )
    const stop = (signal: NodeJS.Signals = 'SIGTERM'): Promise<number> => {
        child.kill(signal)
        return ended
    }
    cleanups.push(() => stop())
    const address = await new Promise<string>((found, failed) => {
        const read = (chunk: Buffer): void => {
            output += chunk.toString()
            const match = /Open (http\S+)/.exec(output)
            if (match) found(match[1] as string)
        }
        child.stdout.on('data', read)
        child.stderr.on('data', read)
        child.on('exit', () => failed(new Error(output)))
    })
    return { address, output: () => output, stop }
}

function folder(): Folder {
    const home = makeHome()
    cleanups.push(() => home.cleanup())
    return home
}

async function signIn(address: string): Promise<string> {
    const entered = await fetch(address, { redirect: 'manual' })
    return entered.headers.get('set-cookie')?.split(';')[0] ?? ''
}

async function logIn(address: string): Promise<Home> {
    const cookie = await signIn(address)
    const { origin } = new URL(address)
    const response = await fetch(`${origin}/api/home`, { headers: { cookie } })
    expect(response.status).toBe(200)
    return (await response.json()) as Home
}

test('start opens the page and the work in one program, and a second start says where it is', async () => {
    const home = folder()
    const first = await start(home, 'start', '--no-open')
    const seen = await logIn(first.address)
    expect(seen.status).toMatchObject({
        running: true,
        stoppedBecause: 'no-app',
    })
    const { origin } = new URL(first.address)
    for (const command of ['start', 'serve', 'daemon']) {
        const second = cli(home, [command, '--no-open'])
        expect(second.code).toBe(0)
        expect(second.stdout).toContain('Already running')
        const link = /Open (http\S+)/.exec(second.stdout)?.[1] as string
        expect(new URL(link).origin).toBe(origin)
        expect((await logIn(link)).status.running).toBe(true)
    }
    expect(await first.stop()).toBe(0)
    const lock = join(home.env.MAINTAIN_HOME as string, 'daemon.lock')
    expect(existsSync(lock)).toBe(false)
}, 60_000)

test('with a public address set, the link is that address’s', async () => {
    const home = folder()
    const config = join(home.env.XDG_CONFIG_HOME as string, 'maintain')
    mkdirSync(config, { recursive: true })
    writeFileSync(
        join(config, 'config.toml'),
        '[web]\nbaseUrl = "https://anna.example.com"\n',
    )
    const first = await start(home, 'start', '--no-open')
    expect(first.address).toStartWith('https://anna.example.com/login/')
    const second = cli(home, ['start', '--no-open'])
    expect(second.stdout).toContain('Open https://anna.example.com/login/')
}, 60_000)

test('the page alone does no work and says so', async () => {
    const home = folder()
    const page = await start(home, 'start', '--page-only')
    expect((await logIn(page.address)).status.running).toBe(false)
}, 60_000)

test('a port already taken is said with one thing to do', async () => {
    const taken = Bun.serve({ port: 0, fetch: () => new Response('') })
    cleanups.push(() => taken.stop(true))
    const home = folder()
    const out = cli(home, ['start', '--port', String(taken.port)])
    expect(out.code).toBe(1)
    expect(out.stderr).toContain(`already uses port ${taken.port}`)
    expect(
        existsSync(join(home.env.MAINTAIN_HOME as string, 'daemon.lock')),
    ).toBe(false)
}, 60_000)

test('the address printed is one a browser can open', () => {
    expect(addressOf('0.0.0.0', 80)).toBe('http://127.0.0.1:80')
    expect(addressOf('::1', 80)).toBe('http://[::1]:80')
    expect(addressOf('menu.local', 80)).toBe('http://menu.local:80')
})

const io = (more: Partial<CliIo>) =>
    ({
        env: {},
        sourceDir: '/$bunfs/root',
        execPath: '/home/sam/my tools/dist/maintain',
        which: () => null,
        ...more,
    }) as CliIo

test('the command shown to start it again is the one that starts it here', () => {
    expect(startCommand(io({}), 4680)).toBe(
        "'/home/sam/my tools/dist/maintain' start",
    )
    const exec = process.execPath
    expect(
        startCommand(io({ execPath: exec, which: () => exec }), 4690),
    ).toMatch(/^bun start --port 4690$/)
    expect(
        startCommand(
            io({ execPath: exec, which: () => exec, sourceDir: '/srv/src' }),
            4680,
        ),
    ).toBe('bun /srv/src/cli.ts start')
    expect(startCommand(io({ env: { MAINTAIN_DATA: '/data' } }), 4680)).toBe(
        'docker start maintain',
    )
    expect(
        startCommand(
            io({ env: { SYSTEMD_EXEC_PID: String(process.pid) } }),
            4680,
        ),
    ).toBe('systemctl --user start maintain')
})

test('the sign-in page names a command that gives a link while it runs', () => {
    const running = (dry: boolean, more: Partial<CliIo>): string =>
        signInCommand(
            io({ ctx: { dry } as CliIo['ctx'], ...more }),
            4680,
            dry ? '--dry-run' : undefined,
        )
    const service = { env: { SYSTEMD_EXEC_PID: String(process.pid) } }
    const container = { env: { MAINTAIN_DATA: '/data' } }
    expect(running(false, service)).toBe(
        "'/home/sam/my tools/dist/maintain' start",
    )
    expect(running(false, container)).toBe(
        'docker exec maintain maintain start',
    )
    expect(running(true, container)).toBe(
        'docker restart maintain && docker logs maintain',
    )
    expect(running(true, { env: { MAINTAIN_HOME: '/tmp/trial' } })).toBe(
        "MAINTAIN_HOME=/tmp/trial '/home/sam/my tools/dist/maintain' start --dry-run",
    )
})

test.skipIf(!(await sandboxAvailable(realCtx({ quiet: true }))))(
    'a change being tried is gone after the program stops, or was killed',
    async () => {
        const mark = `TEST-tried-${process.pid}`
        const { home, state, ids } = layOut(
            triedApp({
                before: {
                    'package.json': `{"name":"bakery","scripts":{"start":"bun serve.js ${mark}"}}`,
                },
                after: {
                    'serve.js':
                        "Bun.serve({ port: process.env.PORT, fetch: () => new Response('open') })",
                },
                page: '/',
            }),
        )
        cleanups.push(() => home.cleanup())
        const running = (): boolean =>
            readdirSync('/proc').some((pid) => {
                try {
                    return readFileSync(
                        `/proc/${pid}/cmdline`,
                        'utf8',
                    ).includes(`serve.js\0${mark}`)
                } catch {
                    return false
                }
            })
        const copy = join(state, 'desks', 'trial')
        const tried = async (): Promise<Running> => {
            const program = await start(home, 'start', '--page-only')
            const headers = {
                cookie: await signIn(program.address),
                'sec-fetch-site': 'same-origin',
            }
            const { origin } = new URL(program.address)
            const about = `${origin}/api/changes/${ids.bread}`
            await fetch(`${origin}/try/${ids.bread}`, {
                method: 'POST',
                headers,
            })
            for (let open = false; !open; await Bun.sleep(100)) {
                const change = (await (
                    await fetch(about, { headers })
                ).json()) as Change
                if (change.trial?.state === 'cannot')
                    throw new Error(change.trial.why ?? '')
                open = change.trial?.state === 'open'
            }
            expect(running()).toBe(true)
            expect(existsSync(copy)).toBe(true)
            return program
        }
        expect(await (await tried()).stop()).toBe(0)
        expect(running()).toBe(false)
        expect(existsSync(copy)).toBe(false)

        await (await tried()).stop('SIGKILL')
        while (running()) await Bun.sleep(50)
        expect(existsSync(copy)).toBe(true)
        await start(home, 'start', '--page-only')
        expect(existsSync(copy)).toBe(false)
    },
    90_000,
)

test('an address for trials that shares cookies with the page is refused, and said', async () => {
    const home = folder()
    const config = join(home.env.XDG_CONFIG_HOME as string, 'maintain')
    mkdirSync(config, { recursive: true })
    writeFileSync(
        join(config, 'config.toml'),
        '[web]\nbaseUrl = "https://anna.example.com"\ntrials = "https://*.trial.example.com"\n',
    )
    const program = await start(home, 'start', '--no-open')
    expect(program.output()).toContain(
        'web.trials is under the same domain as the page (anna.example.com)',
    )
    expect(program.output()).toContain('Until then no change can be tried')
    const { url } = JSON.parse(
        readFileSync(
            join(home.env.MAINTAIN_HOME as string, 'daemon.lock'),
            'utf8',
        ),
    )
    await logIn(`${url}${new URL(program.address).pathname}`)
})
