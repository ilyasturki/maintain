import { closeSync, constants, fstatSync, openSync, opendirSync } from 'node:fs'
import { join } from 'node:path'
import { discard } from '../core/discard.ts'
import { mkdirSync } from '../core/disk.ts'
import type { App } from '../core/registry.ts'
import { fetchMade } from './clone.ts'
import type { FixEnv } from './env.ts'
import { layTree } from './folder.ts'
import { stillOf } from './git.ts'
import { installDependencies } from './install.ts'
import { acquireLock, isLocked } from './lock.ts'
import { type Start, startOf } from './look.ts'
import { INSIDE_DIR, INSIDE_PORT, openNowhere } from './outside.ts'
import { cloneCtx, sandboxActive, scratchDir } from './sandbox.ts'
import { settingsOf } from './settings.ts'
import { namesAsked, notStarting, troubleOf } from './trouble.ts'

const INSTALL_MS = 10 * 60_000
const START_SECONDS = 5 * 60
const DOOR = '/tmp/.maintain-door'
const O_PATH = 0x200000

const deskOf = (home: string): string => join(home, 'desks', 'trial')
const lockOf = (home: string): string => `${deskOf(home)}.lock`

// What a program that was killed left behind.
export function sweepTrial(home: string): void {
    if (!isLocked(lockOf(home))) discard(deskOf(home))
}

// Where the changed app answers, for as long as the trial lasts.
export type Door = { unix: string; port: number }

// The app can write in this folder, so what it holds is opened once, never followed, and used through that.
function openDoor(folder: string): { door: Door; fd: number } | null {
    const listing = opendirSync(folder)
    const name = listing.readSync()?.name
    listing.closeSync()
    if (!name || !/^\d{1,5}$/.test(name)) return null
    let fd: number
    try {
        fd = openSync(join(folder, name), O_PATH | constants.O_NOFOLLOW)
    } catch {
        return null
    }
    if (fstatSync(fd).isSocket())
        return {
            door: { unix: `/proc/self/fd/${fd}`, port: Number(name) },
            fd,
        }
    closeSync(fd)
    return null
}

export type Trying = {
    sha: string
    branch: string
    page: string
    signal: AbortSignal
    opened(door: Door): void
}

// Resolves once everything of it is gone, to why it could not start or go on, null when it was ended.
export async function tryOut(
    given: FixEnv,
    app: App,
    trying: Trying,
): Promise<string | null> {
    const { signal } = trying
    const env = { ...given, signal }
    if (!(await sandboxActive(env))) return 'It cannot be tried here.'
    const lock = acquireLock(lockOf(env.home), env.ctx.now())
    if (!lock) return 'Another change is being tried already.'
    const desk = deskOf(env.home)
    try {
        discard(desk)
        const dir = join(desk, app.id)
        const { sha, branch } = trying
        if (!(await fetchMade(env, app, dir, branch, sha)))
            return 'The copy that holds this change is gone.'
        if (signal.aborted) return null
        await layTree(env, dir, sha, 'all')
        const install = await installDependencies(
            cloneCtx(env, { network: true, sandbox: true }),
            dir,
            INSTALL_MS,
            app.stacks,
            stillOf(dir),
        )
        if (signal.aborted) return null
        if (install && !install.ok)
            return 'What it needs could not be installed.'
        const start = await startOf(env.ctx, stillOf(dir), app.stacks)
        if (!start) return 'It has no page to open.'
        return await keepOpen(env, app, dir, start, trying)
    } catch (error) {
        if (signal.aborted) return null
        env.ctx.log('warn', `${app.id}: trying a change: ${String(error)}`)
        return 'It could not be started.'
    } finally {
        discard(desk)
        lock.release()
    }
}

async function keepOpen(
    env: FixEnv,
    app: App,
    dir: string,
    start: Start,
    { page, signal, opened }: Trying,
): Promise<string | null> {
    const settings = settingsOf(env.home, app.id)
    const carried = Object.keys(settings).length > 0
    const folder = join(deskOf(env.home), '.door')
    mkdirSync(folder, { recursive: true })
    const outside = carried ? await openNowhere() : undefined
    let open: ReturnType<typeof openDoor> = null
    const watch = setInterval(() => {
        open = openDoor(folder)
        if (!open) return
        clearInterval(watch)
        opened(open.door)
    }, 200)
    try {
        const ran = await cloneCtx(env, {
            network: true,
            sandbox: true,
            scratch: scratchDir(env.home, dir),
            binds: ['--bind', folder, DOOR],
            ...(outside ? { outside } : {}),
        }).exec(
            'env',
            [
                'BUN_BE_BUN=1',
                '/tmp/.maintain-run',
                `${INSIDE_DIR}/trial.js`,
                JSON.stringify({
                    ...start,
                    page,
                    proxyPort: INSIDE_PORT,
                    seconds: START_SECONDS,
                    door: DOOR,
                }),
            ],
            {
                cwd: dir,
                env: { ...settings },
                // It is ended by its signal long before.
                timeoutMs: 24 * 60 * 60_000,
                graceMs: 0,
                group: true,
            },
        )
        if (signal.aborted) return null
        if (open) return 'It stopped by itself.'
        type Said = { status: number | null; crashed: boolean; output: string }
        const said = JSON.parse(
            ran.stdout.trim().split('\n').pop() || 'null',
        ) as Said | null
        if (!said) return 'It does not start.'
        const trouble = await troubleOf(env, dir, {
            ...said,
            opens: false,
            asked: namesAsked(said.output).filter(
                (name) => !(name in settings),
            ),
            output: carried ? '' : said.output,
        })
        return (
            trouble ? notStarting(trouble)
            : said.status === null ?
                'It showed no page in the time it was given.'
            :   'The page this change is about shows an error.'
        )
    } finally {
        clearInterval(watch)
        outside?.stop()
        if (open) closeSync((open as { fd: number }).fd)
    }
}
