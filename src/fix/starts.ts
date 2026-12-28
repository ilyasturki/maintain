import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { recordState } from '../core/changes.ts'
import type { Db } from '../core/db.ts'
import { resolveMissing, upsertDetected } from '../core/finding.ts'
import { getMeta, setMeta } from '../core/meta.ts'
import { type App, addressOf, listApps } from '../core/registry.ts'
import { commitOf, detachAt, syncClone } from './clone.ts'
import { isPaused } from './eligibility.ts'
import type { FixEnv } from './env.ts'
import { layTree } from './folder.ts'
import { stillOf } from './git.ts'
import { installDependencies } from './install.ts'
import { acquireLock } from './lock.ts'
import { findBrowser, look, startOf } from './look.ts'
import { pictureApps, savePicture } from './pictures.ts'
import { noteTried } from '../core/tried.ts'
import { tail } from './proof.ts'
import { cloneCtx, sandboxActive } from './sandbox.ts'
import { settingsOf } from './settings.ts'
import { type Trouble, notStarting, troubleOf } from './trouble.ts'

export const START_DETECTOR = 'prod/start'

const AGAIN_MS = 60 * 60_000
const INSTALL_MS = 10 * 60_000
export const NETWORK =
    /ENOTFOUND|EAI_AGAIN|ETIMEDOUT|ECONNRESET|ECONNREFUSED|network/i

export type StartState = {
    at: string
    key: string
    trouble: Trouble | null
    unseen?: 'no-page' | 'no-browser' | null
}

const stateKey = (appId: string): string => `start:${appId}`

export function startState(db: Db, appId: string): StartState | null {
    const stored = getMeta(db, stateKey(appId))
    return stored ? (JSON.parse(stored) as StartState) : null
}

export const lookAgain = (db: Db, appId: string): void =>
    setMeta(db, stateKey(appId), null)

export function checkAgain(db: Db, appId: string): void {
    const state = startState(db, appId)
    if (state)
        setMeta(
            db,
            stateKey(appId),
            JSON.stringify({ ...state, at: new Date(0).toISOString() }),
        )
}

function due(env: FixEnv, appId: string): boolean {
    const state = startState(env.db, appId)
    if (!state) return true
    if (env.ctx.now().getTime() - Date.parse(state.at) >= AGAIN_MS) return true
    return (
        env.db
            .query(
                'SELECT 1 FROM findings WHERE app_id = ? AND merged_at > ? LIMIT 1',
            )
            .get(appId, state.at) !== null
    )
}

async function checkStart(env: FixEnv, app: App): Promise<void> {
    const at = env.ctx.now().toISOString()
    const known = startState(env.db, app.id)
    const dir = join(env.home, 'desks', 'start', app.id)
    const { baseRef } = await syncClone(env, app, dir, { look: true })
    const sha = await commitOf(env, dir, baseRef)
    if (!sha) return
    const settings = settingsOf(env.home, app.id)
    const address = addressOf(env.db, app)
    const key = createHash('sha256')
        .update(
            JSON.stringify([
                sha,
                settings,
                Boolean(address),
                Boolean(findBrowser(env)),
            ]),
        )
        .digest('hex')
    const keep = (
        trouble: Trouble | null,
        unseen: StartState['unseen'],
    ): void =>
        setMeta(
            env.db,
            stateKey(app.id),
            JSON.stringify({ at, key, trouble, unseen }),
        )
    if (known?.key === key) return keep(known.trouble, known.unseen)
    await detachAt(env, dir, sha)
    await layTree(env, dir, sha, 'all')
    const start = await startOf(env.ctx, stillOf(dir), app.stacks)
    let trouble: Trouble | null = null
    let output = ''
    let page = start !== null
    if (start) {
        const install = await installDependencies(
            cloneCtx(env, { network: true, sandbox: true }),
            dir,
            INSTALL_MS,
            app.stacks,
            stillOf(dir),
        )
        if (install && !install.ok) {
            if (install.missing || NETWORK.test(install.output)) return
            trouble = {
                why: 'what it needs could not be installed',
                setting: null,
            }
            output = install.output
        } else {
            const seen = await look(env, {
                dir,
                start,
                page: '/',
                settings,
                screen: true,
            })
            if (env.signal?.aborted) return
            trouble = await troubleOf(env, dir, seen)
            if (!trouble?.setting)
                noteTried(env.db, app.id, 'copy', seen.opens, env.ctx.now())
            output = seen.output
            page = seen.opens || trouble !== null
            const stored = listApps(env.db).find(({ id }) => id === app.id)
            if (!stored) return
            // What is online is the app's own face; this one stands in until it has been seen.
            if (seen.picture && !(address && stored.picture))
                savePicture(env, stored, seen.picture)
        }
    }
    const pageless = !page && !address
    if (pageless) savePicture(env, app, null)
    keep(
        trouble,
        pageless ? 'no-page'
        : findBrowser(env) ? null
        : 'no-browser',
    )
    const now = env.ctx.now()
    const broken = trouble && !trouble.setting ? trouble : null
    if (!broken) {
        resolveMissing(env.db, app.id, START_DETECTOR, new Set(), now)
        return
    }
    const { id } = upsertDetected(
        env.db,
        app.id,
        'prod',
        START_DETECTOR,
        {
            kind: 'does-not-start',
            subject: 'app',
            severity: 'high',
            title: 'Make the app start again',
            detail: notStarting(broken),
            evidence: { output: tail(output, 30) },
            fix: 'agent',
        },
        now,
    )
    recordState(env.db, id, now)
}

export async function checkStarts(env: FixEnv, only?: string): Promise<void> {
    if (!(await sandboxActive(env))) return
    for (const app of listApps(env.db)) {
        if (only && app.id !== only) continue
        if (!app.focus || isPaused(env.db, app.id) || !due(env, app.id))
            continue
        const lock = acquireLock(
            `${env.home}/desks/start/${app.id}.lock`,
            env.ctx.now(),
        )
        if (!lock) continue
        try {
            await checkStart(env, app)
        } catch {
            // An app that cannot be copied or looked at is said by the work that needs it.
        } finally {
            lock.release()
        }
    }
}

export async function seeApps(env: FixEnv, only?: string): Promise<void> {
    await pictureApps(env, only)
    await checkStarts(env, only)
}
