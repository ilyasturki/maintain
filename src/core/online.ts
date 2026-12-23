import { createHash } from 'node:crypto'
import { existsSync, mkdirSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { BRAND } from './brand.ts'
import {
    copiesDir,
    inTurn,
    isCopy,
    makeCopy,
    originOf,
    real,
} from './copies.ts'
import type { Ctx, ExecResult } from './ctx.ts'
import type { Db } from './db.ts'
import { recordEvent } from './events.ts'
import { safeGit, safeGitOut } from './git.ts'
import { getMeta, setMeta } from './meta.ts'
import { isBranchName } from './names.ts'
import {
    type App,
    findApp,
    folderKey,
    listApps,
    ownFolder,
} from './registry.ts'

export type Lost = 'unreachable' | 'slow' | 'gone' | 'empty'

export type Online = {
    problem: Lost | null
    retryAt: string | null
    tries: number
    note: 'renamed' | 'rewritten' | null
    notedAt: string | null
    readAt?: string | null
    copyingSince?: string | null
}

// How much the asker needs it: a version read a moment ago will do, only the one of this instant will, or someone just pressed a button and waits for the answer.
export type Need = 'recent' | 'now' | 'pressed'

const FETCH_MS = 10 * 60_000
const MINUTE = 60_000
const RECENT_MS = 45_000
const COPY_MS = 20 * MINUTE
const WAITS = [10, 30, 60, 180, 360]
const SLOW_WAITS = [60, 360, 1440]

const stateKey = (appId: string): string => `online:${appId}`

export function onlineState(db: Db, appId: string): Online | null {
    const text = getMeta(db, stateKey(appId))
    return text ? (JSON.parse(text) as Online) : null
}

function save(db: Db, appId: string, next: Partial<Online>): void {
    const was = onlineState(db, appId)
    setMeta(
        db,
        stateKey(appId),
        JSON.stringify({
            problem: null,
            retryAt: null,
            tries: 0,
            note: was?.note ?? null,
            notedAt: was?.notedAt ?? null,
            ...next,
        }),
    )
}

function lose(db: Db, ctx: Ctx, app: App, problem: Lost, detail: string): void {
    ctx.log(
        'warn',
        `${app.id}: online copy ${problem}: ${detail.slice(0, 300)}`,
    )
    const was = onlineState(db, app.id)
    // Pressed before the next try was due: the same failure, counted already.
    if (was && waitsToRetry(db, ctx, app.id))
        return save(db, app.id, {
            problem,
            tries: was.tries,
            retryAt: was.retryAt,
        })
    const tries = (was?.tries ?? 0) + 1
    const waits = problem === 'slow' ? SLOW_WAITS : WAITS
    const wait = waits[Math.min(tries, waits.length) - 1] as number
    save(db, app.id, {
        problem,
        tries,
        retryAt: new Date(ctx.now().getTime() + wait * MINUTE).toISOString(),
    })
}

function noted(
    db: Db,
    ctx: Ctx,
    app: App,
    note: 'renamed' | 'rewritten',
): void {
    const at = ctx.now().toISOString()
    save(db, app.id, { note, notedAt: at })
    recordEvent(db, {
        ts: at,
        appId: app.id,
        findingId: null,
        actor: 'runner',
        action: note === 'renamed' ? 'default_renamed' : 'history_rewritten',
    })
}

export const waitsToRetry = (db: Db, ctx: Ctx, appId: string): boolean => {
    const retryAt = onlineState(db, appId)?.retryAt
    return Boolean(retryAt && retryAt > ctx.now().toISOString())
}

const justRead = (db: Db, ctx: Ctx, appId: string): boolean => {
    const readAt = onlineState(db, appId)?.readAt
    const age = readAt ? ctx.now().getTime() - Date.parse(readAt) : -1
    return age >= 0 && age < RECENT_MS
}

export const isBeingCopied = (db: Db, ctx: Ctx, appId: string): boolean => {
    const since = onlineState(db, appId)?.copyingSince
    return Boolean(
        since && ctx.now().getTime() - Date.parse(since) < COPY_MS,
    )
}

async function addressOf(ctx: Ctx, folder: string): Promise<string | null> {
    const url = await originOf(ctx, folder)
    if (!url) return null
    return /^[^/]*:/.test(url) ? url : resolve(folder, url)
}

const run = (ctx: Ctx, dir: string, args: string[]): Promise<ExecResult> =>
    safeGit(ctx, dir, args, { credentials: true, timeoutMs: FETCH_MS })

const has = async (ctx: Ctx, dir: string, ref: string): Promise<boolean> =>
    (await safeGitOut(ctx, dir, [
        'rev-parse',
        '--verify',
        '-q',
        `${ref}^{commit}`,
    ])) !== null

async function remoteHead(ctx: Ctx, dir: string): Promise<string | null> {
    const listed = await run(ctx, dir, [
        'ls-remote',
        '--symref',
        'origin',
        'HEAD',
    ])
    const name = /^ref: refs\/heads\/(\S+)\tHEAD$/m.exec(listed.stdout)?.[1]
    return name && isBranchName(name) ? name : null
}

function rename(db: Db, app: App, branch: string): void {
    db.query('UPDATE apps SET default_branch = ? WHERE id = ?').run(
        branch,
        app.id,
    )
}

async function fetchCopy(db: Db, ctx: Ctx, app: App): Promise<Lost | null> {
    const folder = ownFolder(db, app.id)
    if (folder && existsSync(folder)) {
        const url = await addressOf(ctx, folder)
        if (url && url !== (await originOf(ctx, app.path)))
            await run(ctx, app.path, ['remote', 'set-url', 'origin', url])
    }
    const before = await safeGitOut(ctx, app.path, ['rev-parse', 'HEAD'])
    const fetched = await run(ctx, app.path, [
        'fetch',
        '-q',
        '--prune',
        '--no-recurse-submodules',
        'origin',
    ])
    if (fetched.code !== 0) {
        const problem = fetched.timedOut ? 'slow' : 'unreachable'
        lose(db, ctx, app, problem, fetched.stderr.trim())
        return problem
    }
    let branch = app.defaultBranch
    if (!(await has(ctx, app.path, `origin/${branch}`))) {
        const head = await remoteHead(ctx, app.path)
        if (!head || !(await has(ctx, app.path, `origin/${head}`))) {
            const any = await safeGitOut(ctx, app.path, [
                'for-each-ref',
                '--count=1',
                'refs/remotes/origin',
            ])
            const problem = any ? 'gone' : 'empty'
            lose(db, ctx, app, problem, `no ${branch} online`)
            return problem
        }
        branch = head
        rename(db, app, branch)
        noted(db, ctx, app, 'renamed')
    }
    const rewritten =
        before !== null
        && branch === app.defaultBranch
        && (
            await run(ctx, app.path, [
                'merge-base',
                '--is-ancestor',
                before,
                `origin/${branch}`,
            ])
        ).code === 1
    const reset = await run(ctx, app.path, [
        'checkout',
        '-q',
        '-f',
        '-B',
        branch,
        `origin/${branch}`,
    ])
    if (reset.code !== 0) {
        const problem = reset.timedOut ? 'slow' : 'unreachable'
        lose(db, ctx, app, problem, reset.stderr.trim())
        return problem
    }
    if (rewritten) noted(db, ctx, app, 'rewritten')
    save(db, app.id, { readAt: ctx.now().toISOString() })
    return null
}

// The one place that reads what is online. On failure the last copy stays, and nobody asks again before the retry is due.
export function refreshApp(
    db: Db,
    ctx: Ctx,
    app: App,
    need: Need = 'recent',
): Promise<Lost | null> {
    return inTurn(app.path, async () => {
        const known = onlineState(db, app.id)?.problem
        if (known && need !== 'pressed' && waitsToRetry(db, ctx, app.id))
            return known
        if (need === 'recent' && justRead(db, ctx, app.id)) return null
        const stored = listApps(db).find((a) => a.id === app.id) ?? app
        return await fetchCopy(db, ctx, stored)
    })
}

// An app whose folder has a place online is from then on looked at in a copy of it. Null while that copy cannot be made.
export function adopt(
    db: Db,
    ctx: Ctx,
    home: string,
    app: App,
): Promise<App | null> {
    return inTurn(`adopt:${app.id}`, async () => {
        const stored = listApps(db).find((a) => a.id === app.id)
        if (!stored || isCopy(home, stored.path)) return stored ?? app
        const folder = stored.path
        const url = await addressOf(ctx, folder)
        if (!url) return stored
        if (waitsToRetry(db, ctx, app.id)) return null
        mkdirSync(copiesDir(home), { recursive: true })
        const root = real(copiesDir(home))
        let target = join(root, stored.id)
        for (let n = 2; findApp(db, target)?.path === target; n++)
            target = join(root, `${stored.id}-${n}`)
        if ((await originOf(ctx, target).catch(() => null)) !== url) {
            await rm(target, { recursive: true, force: true })
            const was = onlineState(db, app.id)
            save(db, app.id, {
                ...was,
                copyingSince: ctx.now().toISOString(),
            })
            const failed = await makeCopy(ctx, url, target)
            if (failed) {
                const problem =
                    failed.why === 'failed' ? 'unreachable' : failed.why
                lose(db, ctx, stored, problem, failed.detail)
                return null
            }
        }
        // Changes prepared before the switch were kept in the folder: they stay reachable.
        await run(ctx, target, [
            'fetch',
            '-q',
            folder,
            `+refs/heads/${BRAND}/*:refs/heads/${BRAND}/*`,
        ])
        const head = await safeGitOut(ctx, target, [
            'symbolic-ref',
            '--short',
            'HEAD',
        ])
        const branch = head && isBranchName(head) ? head : stored.defaultBranch
        db.transaction(() => {
            db.query(
                'UPDATE apps SET path = ?, default_branch = ? WHERE id = ?',
            ).run(target, branch, stored.id)
            setMeta(db, folderKey(stored.id), folder)
            recordEvent(db, {
                ts: ctx.now().toISOString(),
                appId: stored.id,
                findingId: null,
                actor: 'runner',
                action: 'copy_made',
            })
        })()
        save(db, stored.id, {})
        return { ...stored, path: target, defaultBranch: branch }
    })
}

export const lookDir = (home: string, key: string): string =>
    join(
        home,
        'looks',
        createHash('sha256').update(key).digest('hex').slice(0, 16),
    )

// A folder with no place online: what was saved in it, never what is being written.
export function savedOnly(ctx: Ctx, home: string, app: App): Promise<App> {
    // Nothing saved to read: the detectors say what is wrong with the folder.
    if (!existsSync(join(app.path, '.git'))) return Promise.resolve(app)
    const dir = lookDir(home, app.path)
    return inTurn(dir, async () => {
        const refreshed =
            existsSync(join(dir, '.git'))
            && (await run(ctx, dir, ['fetch', '-q', '--prune', 'origin'])).code
                === 0
        if (!refreshed) {
            await rm(dir, { recursive: true, force: true })
            mkdirSync(join(dir, '..'), { recursive: true })
            const made = await run(ctx, join(dir, '..'), [
                'clone',
                '-q',
                '-c',
                'core.symlinks=false',
                '--no-recurse-submodules',
                '--',
                app.path,
                dir,
            ])
            if (made.code !== 0) throw new Error(made.stderr.trim())
        }
        const branch = `origin/${app.defaultBranch}`
        await run(ctx, dir, [
            'checkout',
            '-q',
            '-f',
            '-B',
            app.defaultBranch,
            ...((await has(ctx, dir, branch)) ? [branch] : []),
        ])
        await run(ctx, dir, ['clean', '-fdxq'])
        return { ...app, path: dir }
    })
}

// Saved in the folder and not online: the agent does not work on it.
export async function ownWorkWaiting(
    db: Db,
    ctx: Ctx,
    app: App,
): Promise<boolean> {
    const folder = ownFolder(db, app.id)
    if (!folder || !existsSync(folder)) return false
    const online = `origin/${app.defaultBranch}`
    if (!(await has(ctx, app.path, online))) return false
    for (const ref of ['HEAD', `refs/heads/${app.defaultBranch}`]) {
        const sha = await safeGitOut(ctx, folder, [
            'rev-parse',
            '--verify',
            ref,
        ])
        if (!sha) continue
        const sentByOwner = await safeGit(ctx, folder, [
            'merge-base',
            '--is-ancestor',
            sha,
            online,
        ])
        if (sentByOwner.code === 0) continue
        const inCopy = await safeGit(ctx, app.path, [
            'merge-base',
            '--is-ancestor',
            sha,
            online,
        ])
        if (inCopy.code !== 0) return true
    }
    return false
}

// Repairs that what is online has moved past: a problem seen again there is back.
export async function repairsBehind(
    db: Db,
    ctx: Ctx,
    app: App,
): Promise<Set<string>> {
    const behind = new Set<string>()
    const repairs = db
        .query<{ id: string; sha: string; delivery: string | null }, [string]>(
            `SELECT f.id, f.merged_sha AS sha, c.delivery FROM findings f
             LEFT JOIN changes c ON c.id = f.id
             WHERE f.app_id = ? AND f.state = 'merged' AND f.merged_sha IS NOT NULL
               AND f.fix != 'feature' AND f.watch IS NOT 'open' AND f.intent IS NULL`,
        )
        .all(app.id)
    if (repairs.length === 0) return behind
    const branch = app.defaultBranch
    const tracked = await has(ctx, app.path, `origin/${branch}`)
    const tip = await safeGitOut(ctx, app.path, [
        'rev-parse',
        '--verify',
        '-q',
        `${tracked ? 'origin/' : 'refs/heads/'}${branch}^{commit}`,
    ])
    if (!tip) return behind
    const current = !onlineState(db, app.id)?.problem
    for (const { id, sha, delivery } of repairs) {
        if (sha === tip) continue
        const { code } = await safeGit(ctx, app.path, [
            'merge-base',
            '--is-ancestor',
            sha,
            tip,
        ])
        // Sent and no longer there: the history was rewritten without it.
        const dropped = current && delivery !== null && delivery !== 'saved'
        if (code === 0 || dropped) behind.add(id)
    }
    return behind
}
