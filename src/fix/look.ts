import { randomUUID } from 'node:crypto'
import {
    closeSync,
    fstatSync,
    readFileSync,
    realpathSync,
    statSync,
} from 'node:fs'
import { basename, join } from 'node:path'
import { mkdirSync, rmSync, writeFileSync } from '../core/disk.ts'
import { wentFlat } from '../api/png.ts'
import type { Ctx } from '../core/ctx.ts'
import { discard } from '../core/discard.ts'
import type { Proof } from '../core/attempts.ts'
import type { App } from '../core/registry.ts'
import { FixError, type FixEnv } from './env.ts'
import { stillOf } from './git.ts'
import { START_GATE } from './endings.ts'
import { INSIDE_DIR, INSIDE_PORT, openOutside } from './outside.ts'
import { layClean } from './clean.ts'
import type { Shot } from './place.ts'
import { appFolder, tail, usesBun } from './proof.ts'
import {
    LOOK,
    type Sight,
    type Sighted,
    UNSEEN,
    inDarkMode,
    lostFiles,
    unlike,
} from './sight.ts'
import { cloneCtx, openScratch, scratchDir } from './sandbox.ts'
import { type Settings, settingsOf } from './settings.ts'
import { namesAsked, notOpened, troubleOf } from './trouble.ts'
import { openMade, runFrom } from './view.ts'

export type Start = { ways: string[]; folder: string }

export type Look = Sighted & {
    crashed: boolean
    picture: Buffer | null
    // Whether the picture holds all there is to see of the page.
    whole: boolean
    // The same in the visitor's dark mode; null when the page has none.
    darkPicture: Buffer | null
    darkWhole: boolean
    // What the place of a change is read from, at each width.
    shots?: { computer?: Shot; phone?: Shot }
    // Empty when the run carried a setting: what it printed may hold the value in any shape.
    output: string
    asked: string[]
}

const LOOK_SECONDS = 120
const PICTURE_LIMIT = 16_000_000
// Ten screens: past it the picture says it is cut.
const TALLEST = 8000
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47])

const STATIC = ['', 'public', 'dist', 'docs', 'site']

const PYTHON =
    'P=python3; [ -x .venv/bin/python ] && P=.venv/bin/python; exec $P'
const PYTHON_FILES = ['app.py', 'main.py', 'server.py']
const PYTHON_SERVES = /\b(app|uvicorn)\.run\(|serve_forever\(/

// What runs an app that declares no start: npm's own default, then the usual python servers.
async function undeclared(ctx: Ctx, root: string): Promise<string | null> {
    if ((await ctx.readFile(join(root, 'server.js'))) !== null)
        return 'exec node server.js'
    if ((await ctx.readFile(join(root, 'manage.py'))) !== null)
        return `${PYTHON} manage.py runserver 0.0.0.0:$PORT`
    for (const name of PYTHON_FILES)
        if (PYTHON_SERVES.test((await ctx.readFile(join(root, name))) ?? ''))
            return `${PYTHON} ${name}`
    return null
}

export async function startOf(
    ctx: Ctx,
    dir: string,
    stacks: readonly string[] = [],
): Promise<Start | null> {
    const folder = await appFolder(ctx, dir)
    const root = join(dir, folder)
    let scripts: Record<string, string> = {}
    try {
        const pkg = JSON.parse(
            (await ctx.readFile(join(root, 'package.json'))) ?? '{}',
        ) as { scripts?: Record<string, string> }
        scripts = pkg.scripts ?? {}
    } catch {}
    const run = (await usesBun(ctx, root, stacks)) ? 'bun run' : 'npm run'
    const build = scripts.build ? `${run} build && ` : ''
    const ways = [
        ...['start', 'serve', 'preview']
            .filter((name) => scripts[name])
            .slice(0, 1)
            .map((name) => `${build}exec ${run} ${name}`),
        ...(scripts.dev ? [`exec ${run} dev`] : []),
    ]
    if (ways.length > 0) return { ways, folder }
    const plain = await undeclared(ctx, root)
    if (plain) return { ways: [plain], folder }
    for (const place of STATIC)
        if ((await ctx.readFile(join(root, place, 'index.html'))) !== null)
            return { ways: ['files'], folder: join(folder, place) }
    return null
}

const COPY_MS = 5 * 60_000

const BROWSERS = [
    'chromium',
    'chromium-browser',
    'google-chrome',
    'google-chrome-stable',
]

const isUnmeasured = ({ shown }: Look): boolean =>
    shown === null || shown.read === null || shown.read?.darkMissed === true

// Ubuntu's Chromium is a snap, started through a link to snapd or a script: no snap runs in the sandbox.
function ofSnap(browser: string): boolean {
    if (/^snapd?$/.test(basename(browser))) return true
    return (
        statSync(browser).size < 64_000
        && readFileSync(browser, 'utf8').includes('/snap/bin/')
    )
}

const onPath = (): string[] =>
    BROWSERS.flatMap((name) => {
        const found = Bun.which(name)
        return found ? [realpathSync(found)] : []
    })

export function findBrowser(env: FixEnv): string | null {
    if (env.browser !== undefined) return env.browser
    return onPath().find((browser) => !ofSnap(browser)) ?? null
}

// What to install, said when no browser was found: where Chromium is a snap, it is no answer.
export const browserWanted = (release = osRelease()): string =>
    /^ID=ubuntu$/m.test(release) || onPath().some(ofSnap) ?
        'Google Chrome'
    :   'Chrome or Chromium'

const osRelease = (): string => {
    try {
        return readFileSync('/etc/os-release', 'utf8')
    } catch {
        return ''
    }
}

function takePicture(path: string): Buffer | null {
    const fd = openMade(path)
    if (fd === null) return null
    try {
        if (fstatSync(fd).size > PICTURE_LIMIT) return null
        const bytes = readFileSync(fd)
        return bytes.subarray(0, 4).equals(PNG) ? bytes : null
    } finally {
        closeSync(fd)
    }
}

async function copyInside(
    env: FixEnv,
    from: string,
    to: string,
): Promise<void> {
    mkdirSync(to, { recursive: true })
    const copied = await cloneCtx(env, {
        network: false,
        sandbox: true,
        files: [from],
    }).exec('cp', ['-a', '--', `${from}/.`, '.'], {
        cwd: to,
        timeoutMs: COPY_MS,
        group: true,
    })
    if (copied.code !== 0)
        throw new FixError(
            `the app cannot be copied: ${copied.timedOut ? 'it took too long' : copied.stderr.trim().slice(0, 400)}`,
        )
}

export async function look(
    env: FixEnv,
    options: {
        dir: string
        start: Start | null
        page: string
        settings?: Settings
        // Code the AI wrote runs with the owner's settings: it reaches no network, and writes to a copy.
        closed?: boolean
        // The folder whose history serves `dir`, when `dir` is a copy.
        of?: string
        // The address the user typed, which may be private or on another port.
        site?: string
        screen?: boolean
        // Also the whole page at both widths, with what a cut must not go through.
        pages?: boolean
        // Also a second load, to tell what moves by itself.
        twin?: boolean
    },
): Promise<Look> {
    const { start, page, settings = {} } = options
    const closed = options.closed && Object.keys(settings).length > 0
    const dir = closed ? `${options.dir}.closed` : options.dir
    if (closed) {
        discard(dir)
        await copyInside(env, options.dir, dir)
    }
    const scratch = scratchDir(env.home, dir)
    openScratch(scratch)
    const picture = join(scratch, `${randomUUID()}.png`)
    const { resolve } = env.ctx
    const outside =
        closed ?
            await openOutside({
                resolve: () => Promise.resolve([]),
                blocked: () => true,
            })
        : !start && resolve ?
            await openOutside({
                resolve,
                ...(options.site ? { site: options.site } : {}),
            })
        :   undefined
    const browser = findBrowser(env)
    const run = browser ? runFrom(browser) : null
    const ctx = cloneCtx(env, {
        network: true,
        sandbox: true,
        scratch,
        ...(browser ? { programs: [browser] } : {}),
        ...(run ? { binds: run.binds } : {}),
        ...(outside ? { outside } : {}),
        ...(closed || options.of ? { copyOf: options.of ?? options.dir } : {}),
    })
    const result = await ctx
        .exec(
            'env',
            [
                'BUN_BE_BUN=1',
                '/tmp/.maintain-run',
                `${INSIDE_DIR}/look.js`,
                JSON.stringify({
                    ...(start ?? { ways: [], folder: '' }),
                    page,
                    picture,
                    chrome: run?.chrome ?? null,
                    proxyPort: INSIDE_PORT,
                    seconds: LOOK_SECONDS,
                    tallest: options.screen && !options.pages ? 0 : TALLEST,
                    heaviest: PICTURE_LIMIT,
                    pages: options.pages,
                    twin: options.twin,
                    screen: options.screen,
                }),
            ],
            {
                cwd: dir,
                env: { ...settings },
                timeoutMs: (LOOK_SECONDS + 90) * 1000,
                group: true,
            },
        )
        .finally(() => {
            outside?.stop()
            if (closed) discard(dir)
        })
    const take = (end = ''): Buffer | null => {
        const taken = takePicture(`${picture}${end}`)
        discard(`${picture}${end}`)
        return taken
    }
    const [bytes, dark, screen] = [take(), take('.dark'), take('.screen')]
    const [twin, phone, phoneTwin] = [
        take('.twin'),
        take('.phone'),
        take('.phone.twin'),
    ]
    if (closed) discard(scratch)
    type Said = {
        status: number | null
        crashed: boolean
        whole?: boolean
        darkWhole?: boolean
        refused?: boolean
        boxes?: Shot['boxes']
        phoneBoxes?: Shot['boxes']
        sentTo?: string
        served?: Sight
        shown?: Sighted['shown']
        output: string
    }
    let said: Said = { status: null, crashed: false, output: result.stderr }
    try {
        said = JSON.parse(result.stdout.trim().split('\n').pop() ?? '') as Said
    } catch {}
    const opens =
        said.status !== null
        && (said.status < 400 || said.status === 401 || said.status === 403)
    const carried = Object.keys(settings).length > 0
    return {
        opens,
        crashed: said.crashed,
        status: said.status,
        picture: opens ? (screen ?? bytes) : null,
        whole: said.whole === true,
        darkPicture: opens ? dark : null,
        darkWhole: said.darkWhole === true,
        ...(opens
            && options.pages && {
                shots: {
                    ...(bytes
                        && said.boxes && {
                            computer: {
                                picture: bytes,
                                boxes: said.boxes,
                                twin,
                            },
                        }),
                    ...(phone
                        && said.phoneBoxes && {
                            phone: {
                                picture: phone,
                                boxes: said.phoneBoxes,
                                twin: phoneTwin,
                            },
                        }),
                },
            }),
        served: said.served ?? { text: '', parts: 0 },
        shown: said.shown ?? null,
        refused: said.refused === true,
        ...(said.sentTo && { sentTo: said.sentTo }),
        output: carried ? '' : said.output,
        asked: namesAsked(said.output).filter((name) => !(name in settings)),
    }
}

// Said by the name, which is all that is kept of a picture beside its bytes.
export const isWhole = (name: string): boolean => name.endsWith('-whole.png')

export function keepPicture(
    home: string,
    bytes: Buffer,
    whole = false,
): string {
    const name = `${randomUUID()}${whole ? '-whole' : ''}.png`
    const dir = join(home, 'pictures')
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    writeFileSync(join(dir, name), bytes, { mode: 0o600 })
    return name
}

export function dropPicture(
    home: string,
    name: string | null | undefined,
): void {
    if (!name || !/^[\w-]+\.png$/.test(name)) return
    const stem = stemOf(name)
    for (const each of [
        name,
        `${stem}.json`,
        `${stem}-page.png`,
        `${stem}-phone.png`,
        `${stem}-phone-was.png`,
    ])
        rmSync(join(home, 'pictures', each), { force: true })
}

// What a picture is kept with goes by its name.
export const stemOf = (name: string): string =>
    name.replace(/(-whole|-page|-phone|-phone-was)?\.(png|json)$/, '')

export function pageOf(said: string | undefined): string {
    const page = said?.trim() ?? ''
    return /^\/(?!\/)[\w\-./%?=&~+@:,[\]]*$/.test(page) ? page : '/'
}

export type Opening = {
    opens: boolean
    // The page the change is seen on, or the first one when that is where something is wrong.
    before: Look | null
    after: Look | null
    // The one `before` and `after` show.
    route: string
    page: string
    check(page: string, at?: string): Promise<Proof[]>
}

const INSTALL_MS = 10 * 60_000

const noBrowser = (): string =>
    `What its page shows was not seen: that takes ${browserWanted()} on this computer.`

export async function openingOf(
    env: FixEnv,
    app: Pick<App, 'id' | 'stacks'>,
    dir: string,
    base: string,
    mustOpen = false,
): Promise<Opening> {
    const settings = settingsOf(env.home, app.id)
    const see = async (
        page: string,
        at = dir,
        twin = false,
    ): Promise<Look | null> => {
        const start = await startOf(env.ctx, stillOf(dir), app.stacks)
        return (
            start
            && (await look(env, {
                dir: at,
                of: dir,
                start,
                page,
                settings,
                closed: true,
                pages: true,
                twin,
            }))
        )
    }
    // The change is in `dir` by the time its page is known, so the app before it is laid beside.
    const seeBefore = async (page: string): Promise<Look | null> => {
        const at = `${dir}.before`
        try {
            await layClean(env, app, dir, base, INSTALL_MS, at)
            return await see(page, at)
        } finally {
            discard(at)
            discard(scratchDir(env.home, at))
        }
    }
    const first = await see('/')
    const compare = (
        page: string,
        before: Look | null,
        after: Look,
    ): Omit<Proof, 'durationMs'> => {
        const seen = unlike(
            before,
            after,
            page === '/' ? 'Its first page' : 'The page it changes',
            Boolean(
                before?.picture
                && after.picture
                && wentFlat(before.picture, after.picture),
            ),
        )
        const blind =
            isUnmeasured(after) || (before?.opens && isUnmeasured(before))
        const lost = lostFiles(before, after)
        return (
            seen !== null ?
                {
                    name: LOOK,
                    ok: false,
                    detail: seen,
                    ...(lost.length > 0 && { lost }),
                }
            : blind ?
                {
                    name: LOOK,
                    ok: true,
                    level: 'not-run',
                    detail: findBrowser(env) ? UNSEEN : noBrowser(),
                }
            :   {
                    name: LOOK,
                    ok: true,
                    detail: 'its page keeps its text and its files, with no new error',
                }
        )
    }
    const opening: Opening = {
        opens: first?.opens ?? false,
        before: first,
        after: null,
        route: '/',
        page: '/',
        async check(asked, at) {
            const started = env.ctx.now().getTime()
            let page = asked
            let before = first
            let after = await see(page, at, true)
            let sight: Omit<Proof, 'durationMs'> | null = null
            let dark = false
            let route = page
            if (page !== '/') {
                const home = await see('/', at, true)
                if (!after?.opens || (opening.opens && !home?.opens)) {
                    page = route = '/'
                    after = home
                } else {
                    before = await seeBefore(page)
                    sight = compare(page, before, after)
                    dark = inDarkMode(sight.detail)
                    const there = home?.opens && compare('/', first, home)
                    if (there && !there.ok && sight.ok) {
                        route = '/'
                        sight = there
                        before = first
                        after = home
                        dark = inDarkMode(there.detail)
                    } else if (there && !there.ok)
                        sight = {
                            ...sight,
                            detail: `${sight.detail} ${there.detail}`,
                            lost: [
                                ...(sight.lost ?? []),
                                ...(there.lost ?? []),
                            ],
                        }
                    else if (there && there.level === 'not-run' && sight.ok)
                        sight = there
                }
            }
            if (after?.opens && !sight) {
                sight = compare(page, before, after)
                dark = inDarkMode(sight.detail)
            }
            // A page with no dark mode looks the same in it.
            const pictured = (side: Look | null): Look | null =>
                dark && side?.darkPicture ?
                    {
                        ...side,
                        picture: side.darkPicture,
                        whole: side.darkWhole,
                        shots: side.shots?.computer && {
                            computer: {
                                ...side.shots.computer,
                                picture: side.darkPicture,
                                twin: null,
                            },
                        },
                    }
                :   side
            Object.assign(opening, {
                before: pictured(before),
                after: pictured(after),
                route,
                page,
            })
            const durationMs = env.ctx.now().getTime() - started
            if (after?.opens && sight)
                return [
                    {
                        name: START_GATE,
                        ok: true,
                        detail: `the app installs, builds and starts, and ${page === '/' ? 'its first page' : `its page ${page}`} answers`,
                        durationMs,
                    },
                    { ...sight, durationMs: 0 },
                ]
            if (!opening.opens && !mustOpen) {
                const trouble = after && (await troubleOf(env, dir, after))
                return trouble ?
                        [
                            {
                                name: 'start:unopened',
                                ok: true,
                                level: 'not-run',
                                detail: notOpened(trouble.setting),
                                durationMs,
                            },
                        ]
                    :   []
            }
            // With a setting, only the step is told: even the status is the app's to choose.
            const carried = Object.keys(settings).length > 0
            const printed = carried ? '' : `:\n${tail(after?.output ?? '', 30)}`
            const answered =
                carried ? 'shows an error' : `answers ${after?.status}`
            return [
                {
                    name: START_GATE,
                    ok: false,
                    detail:
                        after?.status ?
                            `the app starts but its first page ${answered}${printed}`
                        :   `the app does not start any more${printed}`,
                    durationMs,
                },
            ]
        },
    }
    return opening
}
