import { type ChildProcess, execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import {
    chmodSync,
    copyFileSync,
    mkdirSync,
    rmSync,
    writeFileSync,
} from 'node:fs'
import { join, resolve } from 'node:path'
import { type Page, test as base, expect } from '@playwright/test'
import {
    type Home,
    type Repo,
    holdDaemon,
    holdWork,
    makeHome,
    makeRepo,
    seed,
} from '../tests/kit.ts'
import { type Color, type Shape, drawn } from '../tests/drawn.ts'
import type { SeedApp, SeedFinding, SeedMove, SeedSpec } from '../tests/seed.ts'

const root = resolve(import.meta.dirname, '..')

export const E2E_TOKEN = 'TEST-e2e-token'

export type AiState = 'in' | 'key' | 'out' | 'absent'
type EngineId = 'claude' | 'codex'

const CLAUDE: Record<AiState, string> = {
    in: '{"loggedIn":true,"authMethod":"claude.ai","subscriptionType":"max","email":"sam@example.org"}',
    key: '{"loggedIn":true,"authMethod":"api_key"}',
    out: '{"loggedIn":false}',
    absent: '',
}
const CODEX: Record<AiState, string> = {
    in: '{"account":{"type":"chatgpt","email":"sam@example.org","planType":"plus"}}',
    key: '{"account":{"type":"apiKey"}}',
    out: '{"account":null}',
    absent: '',
}

export type Served = {
    url: string
    home: Home
    state: string
    ids: Record<string, string>
    ai(state: AiState, engine?: EngineId): void
    github(signedIn: boolean): void
    work(app: string): void
    move(id: string, move: Omit<SeedMove, 'id'>): void
    stopServer(): Promise<void>
    startServer(): Promise<void>
    stopService(): void
    startService(): void
    close(): Promise<void>
}

export function startServe(
    home: Home,
    options: { host?: string; token?: string; port?: number } = {},
): Promise<{ url: string; child: ChildProcess }> {
    const args = [
        resolve(root, 'src/cli.ts'),
        'start',
        '--live',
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

function stubAi(home: Home): (state: AiState, engine?: EngineId) => void {
    const at = (name: string) => join(home.path, name)
    const program = (name: string, body: string): string => {
        writeFileSync(
            at(name),
            `#!/bin/sh
state=$(cat '${at(`${name}.json`)}')
[ -n "$state" ] || exit 1
${body}
`,
        )
        chmodSync(at(name), 0o755)
        return at(name)
    }
    home.env.MAINTAIN_CLAUDE_BIN = program(
        'claude',
        `case "$1" in
--version) echo '2.0.0 (Claude Code)' ;;
auth) echo "$state" ;;
*) exit 1 ;;
esac`,
    )
    home.env.MAINTAIN_CODEX_BIN = program(
        'codex',
        `case "$1" in
--version) echo 'codex-cli 1.0.0' ;;
app-server)
    while read -r line; do
        case "$line" in
        *account/read*) printf '{"id":1,"result":%s}\\n' "$state" ;;
        *model/list*) echo '{"id":2,"result":{"data":[]}}' ;;
        *rateLimits*) echo '{"id":1,"result":{}}' ;;
        esac
    done ;;
*) exit 1 ;;
esac`,
    )
    return (state, engine = 'claude') =>
        writeFileSync(
            at(`${engine}.json`),
            (engine === 'claude' ? CLAUDE : CODEX)[state],
        )
}

const GH_LIST = (name: string, homepage: string, days: number) => ({
    full_name: `sam/${name}`,
    name,
    description: null,
    private: true,
    pushed_at: ago(days * 24 * 60),
    homepage,
})

// GitHub is a folder here: git finds sam's apps under it, and gh lists them.
function stubGithub(home: Home): (signedIn: boolean) => void {
    const bin = join(home.path, 'bin')
    const hub = join(home.path, 'github')
    mkdirSync(bin)
    mkdirSync(hub)
    const list = join(hub, 'list.json')
    const real = execFileSync('sh', ['-c', 'command -v git'], {
        encoding: 'utf8',
    }).trim()
    const program = (name: string, body: string): void =>
        writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 })
    program(
        'gh',
        `[ -s '${list}' ] || { echo 'To get started with GitHub CLI, please run:  gh auth login' >&2; exit 4; }
case "$2" in user/repos*) cat '${list}' ;; esac`,
    )
    program(
        'git',
        `for arg; do
    shift
    case "$arg" in https://github.com/sam/*) arg="${hub}/\${arg##*/}" ;; esac
    set -- "$@" "$arg"
done
exec '${real}' "$@"`,
    )
    home.env.PATH = `${bin}:${process.env.PATH}`
    return (signedIn) =>
        writeFileSync(
            list,
            signedIn ?
                JSON.stringify([
                    GH_LIST('plant-diary', 'https://plants.example', 2),
                    GH_LIST('bus-times', '', 40),
                ])
            :   '',
        )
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

const band = (color: Color) =>
    drawn([{ x: 0, y: 0, width: 640, height: 60, color }])

const TEXT = { x: 100, y: 320, width: 420, height: 14 }
const shopPage = (label: Color, width: number) =>
    drawn(
        [
            { x: 0, y: 0, width: 1280, height: 56, color: [32, 82, 122] },
            { ...TEXT, y: 140, width: 700, height: 30, color: [40, 44, 52] },
            ...[0, 1, 2, 3, 4].map((n) => ({
                ...TEXT,
                y: 240 + n * 40,
                width: 900 - n * 90,
                color: [190, 195, 202] as Color,
            })),
            { x: 900, y: 600, width, height: 40, color: label },
        ],
        1280,
        800,
    )

const longPage = (height: number, ...shapes: Shape[]) =>
    drawn(
        [
            { x: 0, y: 0, width: 1280, height: 56, color: [32, 82, 122] },
            ...[300, 700, 1100, 1500].map((y) => ({
                ...TEXT,
                y,
                color: [190, 195, 202] as Color,
            })),
            ...shapes,
        ],
        1280,
        height,
    )

const DRAWN: Record<string, Buffer> = {
    'before.png': band([32, 82, 122]),
    'after.png': band([40, 122, 82]),
    'small-before-whole.png': shopPage([205, 210, 216], 120),
    'small-after-whole.png': shopPage([40, 122, 82], 170),
    'long-before-whole.png': longPage(1700),
    'long-after-whole.png': longPage(1900, {
        ...TEXT,
        y: 1750,
        height: 40,
        color: [40, 122, 82],
    }),
}

export type World = Omit<SeedSpec, 'findings'> & {
    findings?: Record<string, SeedFinding>
    ai?: AiState
    codex?: AiState
    running?: boolean
    working?: string[]
    pictures?: Record<string, string>
}

export async function serve(world: World = {}): Promise<Served> {
    const {
        ai = 'in',
        codex = 'absent',
        running = true,
        working = [],
        findings = {},
    } = world
    const home = makeHome()
    const state = home.env.MAINTAIN_HOME as string
    home.env.HOME = join(home.path, 'user')
    mkdirSync(home.env.HOME, { recursive: true })
    const config = join(home.env.XDG_CONFIG_HOME as string, 'maintain')
    mkdirSync(config, { recursive: true })
    writeFileSync(
        join(config, 'config.toml'),
        '[fix]\nallowUnsandboxed = true\n',
    )
    const setAi = stubAi(home)
    setAi(ai)
    setAi(codex, 'codex')
    const github = stubGithub(home)
    github(false)
    const names = Object.keys(findings)
    const seeded = seed(home, {
        apps: world.apps,
        runs: world.runs,
        paused: world.paused,
        allowance: world.allowance,
        meta: world.meta,
        findings: names.map((name) => ({
            subject: name,
            ...(findings[name] as SeedFinding),
        })),
    })
    const pictures = join(state, 'pictures')
    mkdirSync(pictures, { recursive: true })
    for (const [name, bytes] of Object.entries(DRAWN))
        writeFileSync(join(pictures, name), bytes)
    for (const [name, from] of Object.entries(world.pictures ?? {}))
        copyFileSync(from, join(pictures, name))
    if (running) holdDaemon(state)
    for (const app of working) holdWork(state, app)
    let { url, child } = await startServe(home)
    const port = Number(new URL(url).port)
    return {
        url,
        home,
        state,
        ids: Object.fromEntries(
            names.map((name, i) => [name, seeded[i] as string]),
        ),
        ai: setAi,
        github,
        work: (app) => holdWork(state, app),
        move: (id, move) => void seed(home, { moves: [{ id, ...move }] }),
        stopServer: () => stopServe(child),
        startServer: async () => {
            ;({ child } = await startServe(home, { port }))
        },
        stopService: () => rmSync(join(state, 'daemon.lock'), { force: true }),
        startService: () => holdDaemon(state),
        close: async () => {
            await stopServe(child)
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

const MIN = 60_000
export const ago = (minutes: number): string =>
    new Date(Date.now() - minutes * MIN).toISOString()
export const ahead = (minutes: number): string => ago(-minutes)

export const allowance = (usedPercent: number) => [
    {
        span: 'week' as const,
        usedPercent,
        spentUsd: null,
        resetsAt: ahead(3 * 24 * 60),
    },
]

export const passed = (tests: number) => [
    {
        name: 'install',
        ok: true,
        detail: 'installed',
        durationMs: 900,
    },
    {
        name: 'gate:proof',
        ok: true,
        detail: `${tests} tests pass`,
        durationMs: 4000,
    },
    {
        name: 'gate:start',
        ok: true,
        detail: 'the app starts',
        durationMs: 3000,
    },
    {
        name: 'gate:no-secret',
        ok: true,
        detail: 'clean',
        durationMs: 5,
    },
]

export const APPS: SeedApp[] = [
    {
        id: 'lunchbox',
        name: 'Lunchbox',
        focus: 'build',
        freedom: 'ask',
        url: 'https://lunchbox.example',
        rules: ['The week starts on Monday'],
        startedAt: ago(9000),
    },
    {
        id: 'tidyinvoice',
        name: 'Tidy Invoice',
        focus: 'maintain',
        freedom: 'small',
        rules: ['Never touch past invoices'],
        startedAt: ago(9000),
    },
    {
        id: 'clubcalendar',
        name: 'Club Calendar',
        focus: 'fix',
        freedom: 'ask',
        startedAt: ago(9000),
    },
    {
        id: 'fern',
        name: 'Fern',
        focus: 'maintain',
        freedom: 'ask',
        paused: true,
        pausedAt: ago(14_000),
        startedAt: ago(20_000),
    },
]

const request = (app: string, text: string): SeedFinding => ({
    app,
    watcher: 'review',
    detector: 'user/request',
    kind: 'request',
    title: text,
    detail: text,
    fix: 'feature',
})

export const FINDINGS = {
    ready: {
        ...request('lunchbox', 'Let people sign in with Google'),
        state: 'proposed',
        branch: 'maintain/google',
        change: {
            asked: 'Let people sign in with Google',
            what: 'Sign in with Google',
            why: 'You asked for it: people forget their password.',
            acceptedAt: ago(200),
            beforePicture: 'before.png',
            afterPicture: 'after.png',
            step: 'waiting',
            stepStartedAt: ago(20),
        },
        attempts: [{ how: 'agent', outcome: 'proposed', proofs: passed(42) }],
        events: [{ ts: ago(20), action: 'proposed' }],
        agent: {
            purpose: 'build',
            at: ago(40),
            endedAt: ago(20),
            weekShare: 2,
        },
        says: [
            {
                ts: ago(39),
                sentence: 'Thinking it through',
                detail: {
                    type: 'say',
                    text: 'I start with the **sign-in** page.',
                },
            },
            {
                ts: ago(38),
                sentence: 'Changing the sign-in page',
                detail: {
                    type: 'tool',
                    name: 'Edit',
                    target: 'src/pages/sign-in.svelte',
                },
            },
            {
                ts: ago(37),
                sentence: 'Checking that the app still works',
                detail: {
                    type: 'tool',
                    name: 'run',
                    target: 'bun test\necho done',
                },
            },
        ],
    },
    question: {
        ...request('clubcalendar', 'Stop double bookings'),
        state: 'needs_you',
        change: {
            asked: 'Stop double bookings',
            what: 'Stop two people from booking the same court',
            why: 'You asked for it.',
            acceptedAt: ago(300),
        },
        question: {
            text: 'Two people can book the same court. What happens to the second one?',
            options: ['Refuse it', 'Waiting list'],
            askedAt: ago(90),
        },
    },
    working: {
        ...request('lunchbox', 'Add a shopping list'),
        state: 'fixing',
        change: {
            asked: 'Add a shopping list',
            what: 'A shopping list made from the week’s meals',
            why: 'You asked for it.',
            acceptedAt: ago(30),
            step: 'changing',
            stepStartedAt: ago(4),
        },
        says: [
            { ts: ago(6), sentence: 'Reading how the week is put together' },
            { ts: ago(3), sentence: 'Adding the list under the week' },
            { ts: ago(1), sentence: 'Grouping the same ingredients' },
        ],
    },
    idea: {
        app: 'lunchbox',
        watcher: 'review',
        kind: 'idea',
        title: 'Let people share a week',
        detail: 'A link would do.',
        fix: 'feature',
        change: {
            what: 'Let people share their week with a link',
            why: 'Families plan together.',
        },
    },
    online: {
        app: 'tidyinvoice',
        watcher: 'security',
        fix: 'agent',
        severity: 'high',
        title: 'Close a hole in the PDF export',
        state: 'merged',
        mergedSha: 'a'.repeat(40),
        mergedAt: ago(500),
        change: {
            what: 'Closed a security hole in the PDF export',
            why: 'Someone could read another person’s invoice.',
            step: 'online',
            stepStartedAt: ago(500),
        },
        attempts: [{ how: 'agent', outcome: 'merged', proofs: passed(118) }],
    },
    tried: {
        app: 'tidyinvoice',
        watcher: 'deps',
        fix: 'agent',
        title: 'Update the payment page',
        state: 'gave_up',
        change: {
            what: 'Update the payment page',
            why: 'A newer version keeps payments safe.',
            failure:
                'In the test, the payment page did not open. Nothing was changed.',
        },
        attempts: [
            { how: 'agent', outcome: 'failed_gate', finishedAt: ago(700) },
        ],
        events: [{ ts: ago(700), action: 'gave_up' }],
    },
} satisfies Record<string, SeedFinding>

export const house = (extra: World = {}): World => ({
    apps: APPS,
    findings: FINDINGS,
    working: ['lunchbox'],
    allowance: allowance(38),
    ...extra,
})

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
    start: async ({ browserName: _b }, use) => {
        const open: Served[] = []
        await use(async (world) => {
            const served = await serve(world)
            open.push(served)
            return served
        })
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

export const noSideways = async (page: Page): Promise<void> =>
    expect(
        await page.evaluate(
            () =>
                document.documentElement.scrollWidth
                - document.documentElement.clientWidth,
        ),
    ).toBeLessThanOrEqual(0)

export { expect }
