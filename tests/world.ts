import { writeGithubApp } from '../src/core/github-app.ts'
import { PEM } from './fake-github.ts'
import { execFileSync } from 'node:child_process'
import {
    chmodSync,
    copyFileSync,
    mkdirSync,
    rmSync,
    writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { type Color, type Shape, drawn } from './drawn.ts'
import {
    type Home,
    holdDaemon,
    holdWork,
    makeHome,
    makeRepo,
    seed,
} from './kit.ts'
import type { SeedApp, SeedFinding, SeedSpec } from './seed.ts'

export type AiState = 'in' | 'key' | 'out' | 'absent'
export type EngineId = 'claude' | 'codex'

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

export type Sorted = {
    kind: 'answer' | 'request' | 'dangerous'
    text: string
    harm: string
}

// What the stand-in AI makes of the next thing the person writes.
export const sortAs = (home: Home, sorted: Sorted): void =>
    writeFileSync(join(home.path, 'sorted.json'), JSON.stringify(sorted))

// `unsure` ends well without a sign-in, `silent` prints nothing, `mute` never says what it makes of the code.
export type LoginMode =
    'in' | 'refuse' | 'unsure' | 'silent' | 'mute' | 'elsewhere'

export const CLAUDE_LINK =
    'https://claude.ai/oauth/authorize?code=true&client_id=TEST&state=TEST'
export const CHATGPT_LINK = 'https://auth.openai.com/codex/device'
export const CHATGPT_CODE = 'TEST-CODE9'

// What the real ones print, read up to the address on 29 December 2026 (claude 2.1.358, codex 0.180.0).
const login = (
    at: (name: string) => string,
): string => `mode=$(cat '${at('login.mode')}')
echo $$ > '${at('login.pid')}'
env > '${at('login.env')}'
[ "$mode" = silent ] && exec sleep 600
`
const CLAUDE_LOGIN = (at: (name: string) => string): string => `${login(at)}
link='${CLAUDE_LINK}'
[ "$mode" = elsewhere ] && link='https://claude.ai.example.org/oauth/authorize'
printf 'Opening browser to sign in…\nIf the browser didn'"'"'t open, visit:\n%s\nPaste code here if prompted > ' "$link"
while read -r code; do
    printf '%s\n' "$code" >> '${at('login.code')}'
    [ "$mode" = mute ] && exec sleep 600
    if [ "$mode" = refuse ]; then
        echo "Couldn't log in: That code wasn't accepted. It may be incomplete, expired, already used, or from an earlier sign-in attempt. Sign in again to get a new code." >&2
        exit 1
    fi
    [ "$mode" = unsure ] || echo '${CLAUDE.in}' > '${at('claude.json')}'
    exit 0
done
exec sleep 600`
// The real one forgets the account it has as soon as it starts.
const CODEX_LOGIN = (
    at: (name: string) => string,
): string => `mv "$auth" '${at('forgotten.json')}' 2>/dev/null
${login(at)}
link='${CHATGPT_LINK}'
[ "$mode" = elsewhere ] && link='https://auth.openai.com.example.org/codex/device'
printf '\nWelcome to Codex [v\x1b[90m0.180.0\x1b[0m]\n\x1b[90mOpenAI'"'"'s command-line coding agent\x1b[0m\n\nFollow these steps to sign in with ChatGPT using device code authorization:\n\n1. Open this link in your browser and sign in to your account\n   \x1b[94m%s\x1b[0m\n\n2. Enter this one-time code \x1b[90m(expires in 15 minutes)\x1b[0m\n   \x1b[94m${CHATGPT_CODE}\x1b[0m\n\n\x1b[90mContinue only if you started this login in Codex. If a website or another person gave you this code, cancel.\x1b[0m\n\n' "$link"
while [ ! -e '${at('login.allowed')}' ]; do sleep 0.1; done
[ "$mode" = refuse ] && exit 1
echo '${CODEX.in}' > "$auth"
exit 0`

// What the real ones print for a made-up key, read the same day, and for a key without credit, from their own words.
export type Refusal = 'refused' | 'no credit' | 'unreachable'
const CLAUDE_REFUSES: Record<Refusal, string> = {
    refused:
        '{"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"Invalid API key · Fix external API key"}]},"error":"authentication_failed","api_error_status":401}\n{"type":"result","subtype":"success","is_error":true,"api_error_status":401,"result":"Invalid API key · Fix external API key"}',
    'no credit':
        '{"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"Credit balance is too low"}]},"error":"billing_error","api_error_status":400}\n{"type":"result","subtype":"success","is_error":true,"api_error_status":400,"result":"Credit balance is too low"}',
    unreachable:
        '{"type":"result","subtype":"success","is_error":true,"result":"API Error: Connection error."}',
}
const codexFails = (message: string): string =>
    JSON.stringify({ type: 'turn.failed', error: { message } })
const CODEX_REFUSES: Record<Refusal, string> = {
    refused: codexFails(
        'unexpected status 401 Unauthorized: Incorrect API key provided: sk-proj-********TEST., url: https://api.openai.com/v1/responses, auth error: 401, auth error code: invalid_api_key',
    ),
    'no credit': codexFails(
        'Quota exceeded. Check your plan and billing details.',
    ),
    unreachable: codexFails(
        'stream disconnected before completion: error sending request for url (https://api.openai.com/v1/responses)',
    ),
}

export type StubAi = {
    set(state: AiState, engine?: EngineId): void
    // Every run fails this way until told otherwise, whatever the program says of its sign-in.
    refuse(why: Refusal | null, engine?: EngineId): void
    login(mode: LoginMode): void
    // Says yes on ChatGPT's page.
    allow(): void
}

export function stubAi(home: Home): StubAi {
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
    sortAs(home, { kind: 'request', text: '', harm: 'none' })
    home.env.MAINTAIN_CLAUDE_BIN = program(
        'claude',
        `case "$1" in
--version) echo '2.0.0 (Claude Code)' ;;
auth)
    [ "$2" = logout ] && { echo '${CLAUDE.out}' > '${at('claude.json')}'; exit 0; }
    if [ "$2" != login ]; then
        [ -e '${at('status.slow')}' ] && sleep 1
        if [ -e '${at('status.held')}' ]; then
            touch '${at('status.asked')}'
            while [ -e '${at('status.held')}' ]; do sleep 0.05; done
        fi
        [ -n "$ANTHROPIC_API_KEY" ] && state='${CLAUDE.key}'
        echo "$state"
        exit 0
    fi
    ${CLAUDE_LOGIN(at)} ;;
-p)
    [ -e '${at('claude.refuses')}' ] && [ "$2" != /usage ] && { cat '${at('claude.refuses')}'; exit 1; }
    printf '{"type":"result","subtype":"success","is_error":false,"structured_output":%s}\\n' "$(cat '${at('sorted.json')}')" ;;
*) exit 1 ;;
esac`,
    )
    home.env.MAINTAIN_CODEX_BIN = program(
        'codex',
        `auth="\${CODEX_HOME:-${at('codex-home')}}/auth.json"
state=$(cat "$auth" 2>/dev/null || echo '${CODEX.out}')
case "$1" in
--version) echo 'codex-cli 1.0.0' ;;
app-server)
    while read -r line; do
        case "$line" in
        *account/read*) printf '{"id":1,"result":%s}\\n' "$state" ;;
        *model/list*) echo '{"id":2,"result":{"data":[]}}' ;;
        *rateLimits*) echo '{"id":1,"result":{}}' ;;
        esac
    done ;;
login)
    [ "$2" = --device-auth ] || exit 1
    ${CODEX_LOGIN(at)} ;;
logout) mv "$auth" '${at('forgotten.json')}' ;;
debug) echo '{"models":[]}' ;;
mcp) echo '[]' ;;
exec) cat '${at('codex.refuses')}'; exit 1 ;;
*) exit 1 ;;
esac`,
    )
    const loginAs = (mode: LoginMode): void =>
        writeFileSync(at('login.mode'), mode)
    loginAs('in')
    const own = at('codex-home/auth.json')
    mkdirSync(at('codex-home'))
    home.env.CODEX_HOME = at('codex-home')
    return {
        set(state, engine = 'claude') {
            if (engine === 'claude')
                return writeFileSync(at('claude.json'), CLAUDE[state])
            writeFileSync(at('codex.json'), CODEX[state])
            if (state === 'in' || state === 'key')
                writeFileSync(own, CODEX[state])
            else rmSync(own, { force: true })
        },
        refuse(why, engine = 'claude') {
            const file = at(`${engine}.refuses`)
            if (why === null) return rmSync(file, { force: true })
            const says = engine === 'claude' ? CLAUDE_REFUSES : CODEX_REFUSES
            writeFileSync(file, `${says[why]}\n`)
        },
        login: loginAs,
        allow: () => writeFileSync(at('login.allowed'), ''),
    }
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

const phonePage = (button: Color) =>
    drawn(
        [
            { x: 0, y: 0, width: 780, height: 112, color: [32, 82, 122] },
            { x: 40, y: 1200, width: 700, height: 96, color: button },
        ],
        780,
        1688,
    )

// Drawn when first laid out: the long pages are slow to draw, and most imports need none.
let kept: Record<string, Buffer> | undefined
const drawings = (): Record<string, Buffer> =>
    (kept ??= {
        'before.png': band([32, 82, 122]),
        'after.png': band([40, 122, 82]),
        'small-before-whole.png': shopPage([205, 210, 216], 120),
        'small-after-whole.png': shopPage([40, 122, 82], 170),
        'phones-after-whole.png': shopPage([205, 210, 216], 120),
        'online.png': shopPage([205, 210, 216], 120),
        'long-before-whole.png': longPage(4900),
        'long-after-whole.png': longPage(5100, {
            ...TEXT,
            y: 4950,
            height: 40,
            color: [40, 122, 82],
        }),
        'small-before-phone.png': phonePage([205, 210, 216]),
        'small-after-phone.png': phonePage([40, 122, 82]),
    })

const rows = (image: string, height: number, top: number, bottom: number) => ({
    image,
    width: image.includes('phone') ? 780 : 640,
    height,
    top,
    bottom,
})

const onPhone = {
    before: rows('small-before-phone.png', 1688, 1180, 1320),
    after: rows('small-after-phone.png', 1688, 1180, 1320),
}

const onComputer = (name: string, height: number, top: number) => ({
    ...rows(`${name}-whole.png`, height, top, top + 100),
    width: 1280,
})

// What the program keeps beside a picture: where a change is, and the app as it is online.
const BESIDE: Record<string, object> = {
    'after.json': {
        route: '/',
        phone: onPhone,
        computer: {
            before: rows('before.png', 400, 0, 60),
            after: rows('after.png', 400, 0, 60),
        },
    },
    'small-after.json': {
        route: '/',
        phone: onPhone,
        computer: {
            before: { ...onComputer('small-before', 800, 590), bottom: 650 },
            after: { ...onComputer('small-after', 800, 590), bottom: 650 },
        },
    },
    'phones-after.json': { route: '/', phone: onPhone, computer: null },
    'long-after.json': {
        route: '/',
        phone: null,
        computer: {
            before: onComputer('long-before', 4900, 4800),
            after: { ...onComputer('long-after', 5100, 4800), bottom: 5000 },
        },
    },
    'online.json': {
        phone: 'small-before-phone.png',
        computer: 'small-before-whole.png',
        takenAt: '2026-06-01T09:00:00.000Z',
        address: 'https://lunchbox.example',
    },
}

export type World = Omit<SeedSpec, 'findings'> & {
    findings?: Record<string, SeedFinding>
    ai?: AiState
    codex?: AiState
    running?: boolean
    dry?: boolean
    // For someone else than who set it up; `ways` is what that person turned on.
    hosted?: boolean
    ways?: string[]
    // The host made its App on GitHub.
    app?: boolean
    working?: string[]
    pictures?: Record<string, string>
}

export type LaidOut = {
    home: Home
    state: string
    ids: Record<string, string>
    setAi(state: AiState, engine?: EngineId): void
    signIns: Pick<StubAi, 'login' | 'allow' | 'refuse'>
    github(signedIn: boolean): void
}

// A throwaway install holding invented apps, with stand-ins for the AI and GitHub.
export function layOut(world: World): LaidOut {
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
        `[fix]\nallowUnsandboxed = true\n${world.ways ? `[ai]\nwaysIn = ${JSON.stringify(world.ways)}\n` : ''}`,
    )
    if (world.hosted) home.env.MAINTAIN_DATA = home.path
    if (world.app)
        writeGithubApp(state, {
            appId: 7,
            slug: 'maintain-test',
            pem: PEM,
            webhookSecret: null,
            public: false,
            installationId: null,
            account: null,
        })
    const signIns = stubAi(home)
    const setAi = signIns.set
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
    for (const [name, bytes] of Object.entries(drawings()))
        writeFileSync(join(pictures, name), bytes)
    for (const [name, held] of Object.entries(BESIDE))
        writeFileSync(join(pictures, name), JSON.stringify(held))
    for (const [name, from] of Object.entries(world.pictures ?? {}))
        copyFileSync(from, join(pictures, name))
    if (running) holdDaemon(state)
    for (const app of working) holdWork(state, app)
    return {
        home,
        state,
        ids: Object.fromEntries(
            names.map((name, i) => [name, seeded[i] as string]),
        ),
        setAi,
        signIns,
        github,
    }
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

// Lunchbox with its page as it is online.
export const PICTURED = APPS.map((app) =>
    app.id === 'lunchbox' ? { ...app, picture: 'online.png' } : app,
)

// The change of `ready`, pictured where its button appears.
export const SMALL = {
    ...FINDINGS.ready,
    change: {
        ...FINDINGS.ready.change,
        beforePicture: 'small-before-whole.png',
        afterPicture: 'small-after-whole.png',
    },
}

export const house = (extra: World = {}): World => ({
    apps: APPS,
    findings: FINDINGS,
    working: ['lunchbox'],
    allowance: allowance(38),
    ...extra,
})

export type Tried = {
    before: Record<string, string>
    after: Record<string, string>
    page: string
}

export function triedApp({ before, after, page }: Tried): World {
    const repo = makeRepo({ name: 'bakery', files: before })
    repo.git('checkout', '-q', '-b', 'maintain/bread')
    const headSha = repo.commit('feat: bread', after)
    repo.git('checkout', '-q', 'main')
    return {
        apps: [
            {
                id: 'bakery',
                name: 'Bakery',
                path: repo.path,
                focus: 'build',
                freedom: 'ask',
                startedAt: ago(9000),
            },
        ],
        findings: {
            bread: {
                app: 'bakery',
                watcher: 'review',
                detector: 'request',
                title: 'Show the bread of the day',
                fix: 'feature',
                state: 'proposed',
                branch: 'maintain/bread',
                change: {
                    asked: 'Show the bread of the day',
                    what: 'Show the bread of the day',
                    why: 'People ask for it.',
                    acceptedAt: ago(60),
                },
                attempts: [
                    {
                        how: 'agent',
                        outcome: 'proposed',
                        branch: 'maintain/bread',
                        headSha,
                        proofs: [
                            ...passed(3),
                            {
                                name: 'look',
                                ok: true,
                                detail: `the app starts, its page ${page} answers`,
                                durationMs: 1,
                            },
                        ],
                    },
                ],
            },
        },
    }
}
