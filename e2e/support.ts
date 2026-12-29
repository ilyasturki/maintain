import { type ChildProcess, execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { rmSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { type Page, test as base, expect } from '@playwright/test'
import {
    type Home,
    type Repo,
    holdDaemon,
    holdWork,
    makeRepo,
    seed,
} from '../tests/kit.ts'
import type { SeedMove } from '../tests/seed.ts'
import { fakeGithub } from '../tests/fake-github.ts'
import {
    type AiState,
    type StubAi,
    type EngineId,
    type World,
    layOut,
} from '../tests/world.ts'

export * from '../tests/world.ts'

const root = resolve(import.meta.dirname, '..')

export const E2E_TOKEN = 'TEST-e2e-token'

export type Served = {
    url: string
    home: Home
    state: string
    ids: Record<string, string>
    ai(state: AiState, engine?: EngineId): void
    github(signedIn: boolean): void
    signIns: Pick<StubAi, 'login' | 'allow' | 'refuse'>
    outside: Outside
    work(app: string): void
    move(id: string, move: Omit<SeedMove, 'id'>): void
    stopServer(): Promise<void>
    startServer(): Promise<void>
    stopService(): void
    startService(): void
    close(): Promise<void>
}

// GitHub, Anthropic and OpenAI, as far as the server asks them something.
async function standOutside() {
    const github = fakeGithub()
    const outside = { github, keyAnswer: 200, keys: [] as string[] }
    const server = createServer(async (asked, answer) => {
        const [, who = '', ...path] = (asked.url ?? '').split('/')
        const { authorization = '', 'x-api-key': key = '' } = asked.headers
        if (who !== 'github') {
            outside.keys.push(`${who} ${String(key) || authorization}`)
            answer.writeHead(outside.keyAnswer).end('{}')
            return
        }
        const said = await github.answer(
            new Request(`https://api.github.com/${path.join('/')}`, {
                method: asked.method ?? 'GET',
                headers: { authorization },
            }),
        )
        answer.writeHead(said.status).end(await said.text())
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const at = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    return {
        outside,
        env: { MAINTAIN_GITHUB_API: `${at}/github`, MAINTAIN_KEY_CHECK: at },
        close: () => server.close(),
    }
}
type Outside = Awaited<ReturnType<typeof standOutside>>['outside']

export function startServe(
    home: Home,
    options: {
        host?: string
        token?: string
        port?: number
        dry?: boolean
    } = {},
): Promise<{ url: string; child: ChildProcess }> {
    const args = [
        resolve(root, 'src/cli.ts'),
        'start',
        options.dry ? '--dry-run' : '--live',
        '--page-only',
        '--port',
        String(options.port ?? 0),
    ]
    if (options.host) args.push('--host', options.host)
    const child = spawn('bun', args, {
        env: {
            ...process.env,
            ...home.env,
            MAINTAIN_TOKEN: options.token ?? E2E_TOKEN,
        },
        stdio: ['ignore', 'pipe', 'inherit'],
    })
    return new Promise((done, fail) => {
        let output = ''
        child.stdout?.on('data', (said: Buffer) => {
            output += said.toString()
            const match = /Open http:\/\/[^:\s]+:(\d+)/.exec(output)
            if (match) done({ url: `http://127.0.0.1:${match[1]}`, child })
        })
        child.on('exit', (code) =>
            fail(new Error(`maintain start exited with ${code}`)),
        )
    })
}

export async function stopServe(child: ChildProcess): Promise<void> {
    if (child.exitCode !== null || child.signalCode !== null) return
    const gone = once(child, 'exit')
    child.kill()
    await gone
}

export function onGithub(served: Served, name: string): void {
    const repo = makeRepo({
        parent: served.home.path,
        name: `${name}-made`,
        files: { 'package.json': `{"name":"${name}"}`, 'bun.lock': '' },
    })
    repo.git(
        'clone',
        '-q',
        '--bare',
        '.',
        join(served.home.path, 'github', `${name}.git`),
    )
}

export async function serve(world: World = {}): Promise<Served> {
    const { home, state, ids, setAi, github, signIns } = layOut(world)
    const around = await standOutside()
    Object.assign(home.env, around.env)
    let { url, child } = await startServe(home, { dry: world.dry })
    const port = Number(new URL(url).port)
    return {
        url,
        home,
        state,
        ids,
        ai: setAi,
        github,
        signIns,
        outside: around.outside,
        work: (app) => holdWork(state, app),
        move: (id, move) => void seed(home, { moves: [{ id, ...move }] }),
        stopServer: () => stopServe(child),
        startServer: async () => {
            ;({ child } = await startServe(home, { port, dry: world.dry }))
        },
        stopService: () => rmSync(join(state, 'daemon.lock'), { force: true }),
        startService: () => holdDaemon(state),
        close: async () => {
            await stopServe(child)
            around.close()
            home.cleanup()
        },
    }
}

export async function api<T>(served: Served, path: string): Promise<T> {
    const response = await fetch(`${served.url}${path}`, {
        headers: { authorization: `Bearer ${E2E_TOKEN}` },
    })
    if (!response.ok) throw new Error(`${path}: ${response.status}`)
    return (await response.json()) as T
}

export function command(served: Served, ...args: string[]): void {
    execFileSync('bun', [resolve(root, 'src/cli.ts'), ...args, '--live'], {
        env: { ...process.env, ...served.home.env },
        stdio: 'ignore',
    })
}

export async function addFolder(served: Served, path: string): Promise<void> {
    const response = await fetch(`${served.url}/api/projects/add`, {
        method: 'POST',
        headers: { authorization: `Bearer ${E2E_TOKEN}` },
        body: JSON.stringify({ address: path, focus: 'maintain' }),
    })
    if (!response.ok) throw new Error(await response.text())
}

export function makeFolder(served: Served, name: string): Repo {
    return makeRepo({
        parent: served.home.env.HOME,
        name,
        files: { 'package.json': `{"name":"${name}"}`, 'bun.lock': '' },
    })
}

export const test = base.extend<{
    start: (world?: World) => Promise<Served>
    errors: string[]
}>({
    start: async ({ page }, use) => {
        const open: Served[] = []
        await use(async (world) => {
            const served = await serve(world)
            open.push(served)
            return served
        })
        await page.unrouteAll({ behavior: 'ignoreErrors' })
        for (const served of open) await served.close()
    },
    errors: [
        async ({ page }, use) => {
            const errors: string[] = []
            page.on('pageerror', (error) => errors.push(error.message))
            await use(errors)
            expect(errors).toEqual([])
        },
        { auto: true },
    ],
})

export const title = (page: Page) =>
    page.getByRole('heading', { level: 1 }).and(page.locator(':not([inert] *)'))
export const strip = (page: Page) =>
    page.getByRole('status').and(page.locator('.said'))
export const sheet = (page: Page) => page.getByRole('dialog')
export const button = (page: Page, name: string | RegExp) =>
    page.getByRole('button', { name, exact: typeof name === 'string' })

// The answer of `path`, with fields its seed cannot hold.
export const answering = (page: Page, path: string, more: object) =>
    page.route(
        (url) => url.pathname === path,
        async (route) => {
            const response = await route.fetch()
            const body = (await response.json()) as object
            await route.fulfill({ response, json: { ...body, ...more } })
        },
    )

// From nothing, as someone opening the address does.
export async function visit(
    page: Page,
    served: Served,
    path = '',
): Promise<void> {
    await page.goto('about:blank')
    await page.goto(`${served.url}/#/${path}`)
}

export const noSideways = async (page: Page): Promise<void> =>
    expect(
        await page.evaluate(
            () =>
                document.documentElement.scrollWidth
                - document.documentElement.clientWidth,
        ),
    ).toBeLessThanOrEqual(0)

export { expect }
