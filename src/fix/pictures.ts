import { existsSync, mkdirSync, readdirSync, rmSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { getChange, patchChange } from '../core/changes.ts'
import { recordRunEvent } from '../core/live.ts'
import { type App, listApps, addressOf, isTyped } from '../core/registry.ts'
import { layClean } from './clean.ts'
import { isPaused } from './eligibility.ts'
import type { FixEnv } from './env.ts'
import { stillOf } from './git.ts'
import {
    type Opening,
    dropPicture,
    findBrowser,
    keepPicture,
    look,
    startOf,
} from './look.ts'
import { isTestFile } from './proof.ts'
import { sandboxActive } from './sandbox.ts'

const DAY_MS = 24 * 60 * 60_000
const UNSAVED_MS = 60 * 60_000
const INSTALL_MS = 10 * 60_000

export async function keepPictures(
    env: FixEnv,
    app: App,
    change: {
        id: string
        dir: string
        base: string
        paths: readonly string[]
        opening: Opening | null
    },
): Promise<void> {
    const old = getChange(env.db, change.id)
    dropPicture(env.home, old.beforePicture)
    dropPicture(env.home, old.afterPicture)
    patchChange(env.db, change.id, { beforePicture: null, afterPicture: null })
    const { opening, dir } = change
    const after = opening?.after?.picture
    if (!after || change.paths.every(isTestFile)) return
    let before = opening.before
    if (opening.page !== '/') {
        const { at } = await layClean(env, app, dir, change.base, INSTALL_MS)
        const start = await startOf(env.ctx, stillOf(dir), app.stacks)
        before =
            start
            && (await look(env, {
                dir: at,
                of: dir,
                start,
                page: opening.page,
            }))
    }
    const afterPicture = keepPicture(env.home, after, opening.after?.whole)
    // One name on both sides says that the two are the same.
    const beforePicture =
        (
            before?.picture?.equals(after)
            && before.whole === opening.after?.whole
        ) ?
            afterPicture
        : before?.picture ? keepPicture(env.home, before.picture, before.whole)
        : null
    patchChange(env.db, change.id, { beforePicture, afterPicture })
}

function prune(env: FixEnv): void {
    const dir = join(env.home, 'pictures')
    const used = new Set(
        env.db
            .query<{ name: string }, []>(
                `SELECT picture AS name FROM apps WHERE picture IS NOT NULL
                 UNION SELECT before_picture FROM changes WHERE before_picture IS NOT NULL
                 UNION SELECT after_picture FROM changes WHERE after_picture IS NOT NULL`,
            )
            .all()
            .map((row) => row.name),
    )
    for (const name of existsSync(dir) ? readdirSync(dir) : []) {
        const path = join(dir, name)
        if (used.has(name)) continue
        const age =
            Date.now()
            - (statSync(path, { throwIfNoEntry: false })?.mtimeMs ?? 0)
        if (age > UNSAVED_MS) rmSync(path, { force: true })
    }
}

export function savePicture(
    env: FixEnv,
    app: App,
    picture: Buffer | null,
): void {
    if (!picture && !app.picture) return
    dropPicture(env.home, app.picture)
    env.db
        .query('UPDATE apps SET picture = ? WHERE id = ?')
        .run(picture && keepPicture(env.home, picture), app.id)
    prune(env)
    recordRunEvent(env.db, {
        ts: env.ctx.now().toISOString(),
        appId: app.id,
        kind: 'state',
        sentence: 'Its picture is new',
    })
}

export async function pictureApps(env: FixEnv, only?: string): Promise<void> {
    if (!findBrowser(env) || !(await sandboxActive(env))) return
    const now = env.ctx.now()
    const due = new Set(
        env.db
            .query<{ id: string }, [string]>(
                'SELECT id FROM apps WHERE url IS NOT NULL AND (picture_at IS NULL OR picture_at <= ?)',
            )
            .all(new Date(now.getTime() - DAY_MS).toISOString())
            .map((row) => row.id),
    )
    for (const app of listApps(env.db)) {
        if (!due.has(app.id) || (only && app.id !== only)) continue
        const url = addressOf(env.db, app)
        if (!url || isPaused(env.db, app.id)) continue
        env.db
            .query('UPDATE apps SET picture_at = ? WHERE id = ?')
            .run(now.toISOString(), app.id)
        const dir = join(env.home, 'desks', 'picture', app.id)
        mkdirSync(dir, { recursive: true })
        let picture: Buffer | null = null
        try {
            picture = (
                await look(env, {
                    dir,
                    start: null,
                    page: url,
                    screen: true,
                    ...(isTyped(env.db, app) ? { site: url } : {}),
                })
            ).picture
        } catch {}
        const stored = listApps(env.db).find(({ id }) => id === app.id)
        if (picture && stored) savePicture(env, stored, picture)
    }
}
