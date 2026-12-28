import { existsSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import type { Pages, Place } from '../api/product.ts'
import { mkdirSync, rmSync, writeFileSync } from '../core/disk.ts'
import { getChange, patchChange } from '../core/changes.ts'
import { recordRunEvent } from '../core/live.ts'
import { noteTried } from '../core/tried.ts'
import { type App, listApps, addressOf, isTyped } from '../core/registry.ts'
import { isPaused } from './eligibility.ts'
import type { FixEnv } from './env.ts'
import {
    type Look,
    type Opening,
    dropPicture,
    findBrowser,
    keepPicture,
    look,
    stemOf,
} from './look.ts'
import { type Band, type Shot, bandOf } from './place.ts'
import { isTestFile } from './proof.ts'
import { sandboxActive } from './sandbox.ts'

const DAY_MS = 24 * 60 * 60_000
const UNSAVED_MS = 60 * 60_000

export function keepPictures(
    env: FixEnv,
    change: {
        id: string
        paths: readonly string[]
        opening: Opening | null
    },
): void {
    const old = getChange(env.db, change.id)
    dropPicture(env.home, old.beforePicture)
    dropPicture(env.home, old.afterPicture)
    patchChange(env.db, change.id, { beforePicture: null, afterPicture: null })
    const { opening } = change
    const after = opening?.after?.picture
    if (!after || change.paths.every(isTestFile)) return
    const { before } = opening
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
    if (beforePicture && before)
        keepPlace(env.home, opening, afterPicture, beforePicture)
}

const PHONE_SCALE = 2

// Kept beside the picture they belong to, under its name.
function keepBeside(home: string, name: string, bytes: Buffer): string {
    writeFileSync(join(home, 'pictures', name), bytes, { mode: 0o600 })
    return name
}

function keepPlace(
    home: string,
    { before, after, route }: Opening,
    afterPicture: string,
    beforePicture: string,
): void {
    const band = (was?: Shot, is?: Shot, scale = 1): Band | null =>
        was && is ? bandOf(was, is, scale) : null
    const [was, is] = [before?.shots, after?.shots]
    const computer = band(was?.computer, is?.computer)
    const phone = band(was?.phone, is?.phone, PHONE_SCALE)
    if (!computer && !phone) return
    const stem = stemOf(afterPicture)
    const place: Place = {
        route,
        computer: computer && {
            before: { ...computer.before, image: beforePicture },
            after: { ...computer.after, image: afterPicture },
        },
        phone: phone && {
            before: {
                ...phone.before,
                image: keepBeside(
                    home,
                    `${stem}-phone-was.png`,
                    was!.phone!.picture,
                ),
            },
            after: {
                ...phone.after,
                image: keepBeside(
                    home,
                    `${stem}-phone.png`,
                    is!.phone!.picture,
                ),
            },
        },
    }
    keepBeside(home, `${stem}.json`, Buffer.from(JSON.stringify(place)))
}

function keepPages(
    env: FixEnv,
    name: string,
    address: string,
    shots: NonNullable<Look['shots']>,
): void {
    const stem = stemOf(name)
    const keep = (end: string, shot?: Shot): string | null =>
        shot ? keepBeside(env.home, `${stem}-${end}.png`, shot.picture) : null
    const pages: Pages = {
        computer: keep('page', shots.computer),
        phone: keep('phone', shots.phone),
        takenAt: env.ctx.now().toISOString(),
        address,
    }
    if (pages.computer || pages.phone)
        keepBeside(env.home, `${stem}.json`, Buffer.from(JSON.stringify(pages)))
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
            .map((row) => stemOf(row.name)),
    )
    for (const name of existsSync(dir) ? readdirSync(dir) : []) {
        const path = join(dir, name)
        if (used.has(stemOf(name))) continue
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
    online?: { address: string; shots: NonNullable<Look['shots']> },
): void {
    if (!picture && !app.picture) return
    dropPicture(env.home, app.picture)
    const name = picture && keepPicture(env.home, picture)
    if (name && online) keepPages(env, name, online.address, online.shots)
    env.db.query('UPDATE apps SET picture = ? WHERE id = ?').run(name, app.id)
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
        let seen: Look | null = null
        try {
            seen = await look(env, {
                dir,
                start: null,
                page: url,
                screen: true,
                pages: true,
                ...(isTyped(env.db, app) ? { site: url } : {}),
            })
        } catch {}
        // No answer at all may be this computer's own network.
        if (seen && seen.status !== null)
            noteTried(
                env.db,
                app.id,
                'page',
                seen.opens && !seen.refused,
                env.ctx.now(),
            )
        const stored = listApps(env.db).find(({ id }) => id === app.id)
        if (seen?.picture && stored)
            savePicture(env, stored, seen.picture, {
                address: url,
                shots: seen.shots ?? {},
            })
    }
}
