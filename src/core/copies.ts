import { isPublic } from '../fix/outside.ts'
import { existsSync, realpathSync } from 'node:fs'
import { basename, dirname, isAbsolute, join } from 'node:path'
import { mkdirSync, rename, rm } from './disk.ts'
import type { Ctx } from './ctx.ts'
import type { Db } from './db.ts'
import { UsageError } from './errors.ts'
import { safeGit, safeGitOut } from './git.ts'
import {
    type App,
    addApp,
    findApp,
    listApps,
    parseRemote,
    remoteHomepage,
    setUrl,
} from './registry.ts'
import { guessUrl } from './web-address.ts'

const CLONE_MS = 15 * 60_000

const choosingDir = (home: string): string => join(home, 'choosing')

export const copiesDir = (home: string): string => join(home, 'apps')

export const isChosen = (home: string, path: string): boolean =>
    path.startsWith(`${real(choosingDir(home))}/`)

export const real = (path: string): string => {
    try {
        return realpathSync(path)
    } catch {
        return path
    }
}

export const isCopy = (home: string, path: string): boolean =>
    dirname(path) === real(copiesDir(home))

// Work on the app in `to` starts from the copy `from` holds of it, which stays as it is.
export async function lendCopy(
    db: Db,
    ctx: Ctx,
    from: string,
    to: string,
    app: App,
): Promise<App> {
    if (!isCopy(from, app.path)) return app
    mkdirSync(copiesDir(to), { recursive: true })
    const path = join(real(copiesDir(to)), basename(app.path))
    const copied = await ctx.exec('cp', ['-a', '--', app.path, path], {
        timeoutMs: CLONE_MS,
    })
    if (copied.code !== 0) return app
    db.query('UPDATE apps SET path = ? WHERE id = ?').run(path, app.id)
    return { ...app, path }
}

export type Address = { url: string; name: string; github: string | null }

export function isBare(path: string): boolean {
    return (
        existsSync(join(path, 'HEAD'))
        && existsSync(join(path, 'objects'))
        && !existsSync(join(path, '.git'))
    )
}

const BAD_ADDRESS = 'This is not an address of an app that can be copied'

// A folder someone works in is added where it is; everything else is copied.
export function isAddress(given: string): boolean {
    return !isAbsolute(given) || isBare(given)
}

export function parseAddress(given: string): Address {
    let text = given.trim()
    if (/^(www\.)?github\.com\//i.test(text)) text = `https://${text}`
    const web =
        /^https?:\/\/(?:www\.)?github\.com\/([\w.-]+)\/([\w.-]+?)(?:\.git)?(?:[/?#].*)?$/i.exec(
            text,
        ) ?? /^([\w-][\w.-]*)\/([\w.-]+?)(?:\.git)?$/.exec(text)
    const ssh = /^(?:ssh:\/\/)?git@github\.com[:/]/i.test(text)
    const repo =
        web ? `${web[1]}/${web[2]}`
        : ssh ? parseRemote(text)
        : null
    const url = web ? `https://github.com/${repo}.git` : text
    const known =
        /^(https?|ssh|git|file):\/\/[^\s]+$/.test(url)
        || /^[\w.-]+@[\w.-]+:[^\s:]+$/.test(url)
        || (isAbsolute(url) && isBare(url))
    if (!known) throw new UsageError(BAD_ADDRESS)
    const parsed = URL.parse(url)
    if (parsed && /^https?:$/.test(parsed.protocol) && parsed.username)
        throw new UsageError(
            'Leave the password out of the address: sign in to git on this computer instead',
        )
    if (parsed?.password) throw new UsageError(BAD_ADDRESS)
    const name = basename(url.replace(/\/+$/, '').replace(/:/g, '/')).replace(
        /\.git$/,
        '',
    )
    if (!name || name.startsWith('.') || name.startsWith('-'))
        throw new UsageError(BAD_ADDRESS)
    return { url, name, github: repo }
}

export const originOf = (ctx: Ctx, path: string): Promise<string | null> =>
    safeGitOut(ctx, path, ['remote', 'get-url', 'origin'])

async function existing(
    db: Db,
    ctx: Ctx,
    home: string,
    address: Address,
): Promise<App | null> {
    for (const app of listApps(db)) {
        if (address.github && app.remote === address.github) return app
        if (
            isCopy(home, app.path)
            && (await originOf(ctx, app.path)) === address.url
        )
            return app
    }
    return null
}

const queues = new Map<string, Promise<unknown>>()

export function inTurn<T>(key: string, run: () => Promise<T>): Promise<T> {
    const next = (queues.get(key) ?? Promise.resolve()).then(run, run)
    queues.set(
        key,
        next.catch(() => {}),
    )
    return next
}

export type NotCopied = { why: 'failed' | 'slow' | 'empty'; detail: string }

export async function makeCopy(
    ctx: Ctx,
    url: string,
    target: string,
): Promise<NotCopied | null> {
    const partial = `${target}.partial`
    await rm(partial, { recursive: true, force: true })
    const result = await safeGit(
        ctx,
        dirname(target),
        [
            'clone',
            '-q',
            '-c',
            'core.symlinks=false',
            '--no-recurse-submodules',
            '--',
            url,
            partial,
        ],
        { credentials: true, timeoutMs: CLONE_MS },
    )
    const failed =
        result.code !== 0 ?
            {
                why: result.timedOut ? ('slow' as const) : ('failed' as const),
                detail: (result.stderr || result.stdout).trim().slice(0, 400),
            }
        : (
            (await safeGitOut(ctx, partial, ['rev-parse', '--verify', 'HEAD']))
            === null
        ) ?
            { why: 'empty' as const, detail: 'no commit' }
        :   null
    if (failed) await rm(partial, { recursive: true, force: true })
    else await rename(partial, target)
    return failed
}

async function clone(
    ctx: Ctx,
    address: Address,
    target: string,
): Promise<void> {
    const failed = await makeCopy(ctx, address.url, target)
    if (!failed) return
    ctx.log('warn', `copy of ${address.name}: ${failed.detail}`)
    throw new UsageError(
        failed.why === 'empty' ?
            'There is nothing in this app yet'
        :   'This app could not be copied. Check the address, and that this computer is signed in to it. Nothing was changed',
    )
}

const slugOf = (address: Address): string =>
    address.name.replace(/[^\w.-]+/g, '-')

async function chosenCopy(
    ctx: Ctx,
    home: string,
    address: Address,
): Promise<string | null> {
    const path = join(real(choosingDir(home)), slugOf(address))
    return existsSync(path) && (await originOf(ctx, path)) === address.url ?
            path
        :   null
}

export const forgetChosen = (home: string): Promise<void> =>
    inTurn(copiesDir(home), () =>
        rm(choosingDir(home), { recursive: true, force: true }),
    )

// Only the last app looked at is kept, and `addCopy` takes it over.
export async function copyToChoose(
    db: Db,
    ctx: Ctx,
    home: string,
    given: string,
): Promise<{ path: string; name: string }> {
    const address = parseAddress(given)
    return inTurn(copiesDir(home), async () => {
        const known = await existing(db, ctx, home, address)
        if (known) return { path: known.path, name: known.name }
        const { name } = address
        const chosen = await chosenCopy(ctx, home, address)
        if (chosen) return { path: chosen, name }
        await rm(choosingDir(home), { recursive: true, force: true })
        mkdirSync(choosingDir(home), { recursive: true })
        const path = join(real(choosingDir(home)), slugOf(address))
        await clone(ctx, address, path)
        return { path, name }
    })
}

export async function addCopy(
    db: Db,
    ctx: Ctx,
    home: string,
    given: string,
): Promise<{ app: App; created: boolean }> {
    const address = parseAddress(given)
    mkdirSync(copiesDir(home), { recursive: true })
    return inTurn(copiesDir(home), async () => {
        const known = await existing(db, ctx, home, address)
        if (known) return { app: known, created: false }
        const slug = slugOf(address)
        let target = join(real(copiesDir(home)), slug)
        for (let n = 2; findApp(db, target); n++)
            target = join(real(copiesDir(home)), `${slug}-${n}`)
        // Left behind by an app removed since: it is the tool's own copy.
        await rm(target, { recursive: true, force: true })
        const chosen = await chosenCopy(ctx, home, address)
        if (chosen) await rename(chosen, target)
        else await clone(ctx, address, target)
        const added = await addApp(db, ctx, target, {
            name: address.name,
            remote: address.github,
        })
        return { ...added, app: await guessAddress(db, ctx, added.app) }
    })
}

export async function guessAddress(db: Db, ctx: Ctx, app: App): Promise<App> {
    if (app.url) return app
    const homepage =
        app.remote ? await remoteHomepage(ctx, app.remote) : undefined
    const url = await guessUrl(ctx, app.path, homepage)
    return url && (await isPublic(ctx, url)) ? setUrl(db, app, url) : app
}
