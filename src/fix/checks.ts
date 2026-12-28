import { join } from 'node:path'
import { patchChange, recordState } from '../core/changes.ts'
import {
    CHECKS_DETECTOR,
    CHECKS_KIND,
    CHECKS_SUBJECT,
    checksId,
    checksRepair,
    hasOwnChecks,
    noteOwnChecks,
} from '../core/checks.ts'
import type { Db } from '../core/db.ts'
import {
    getFinding,
    resolveMissing,
    transition,
    upsertDetected,
} from '../core/finding.ts'
import { getMeta, setMeta } from '../core/meta.ts'
import { loadConfigs, resolveFixLimits } from '../core/policy.ts'
import { noteTried } from '../core/tried.ts'
import { type App, listApps } from '../core/registry.ts'
import { commitOf, detachAt, syncClone } from './clone.ts'
import { isPaused } from './eligibility.ts'
import { ENDINGS, type Ending, missingProgram } from './endings.ts'
import type { FixEnv } from './env.ts'
import { prepareFlake } from './flake.ts'
import { layTree } from './folder.ts'
import { stillOf } from './git.ts'
import { installDependencies } from './install.ts'
import { acquireLock } from './lock.ts'
import {
    detectProof,
    displayCommand,
    missingIn,
    runProof,
    tail,
} from './proof.ts'
import { cloneCtx, sandboxActive, sandboxRefusal } from './sandbox.ts'

const AGAIN_MS = 60 * 60_000

type Looked = { sha: string; at: string; missing: boolean }

const stateKey = (appId: string): string => `checks:${appId}`

function isKnown(env: FixEnv, appId: string, sha: string): boolean {
    const stored = getMeta(env.db, stateKey(appId))
    if (!stored || hasOwnChecks(env.db, appId) === null) return false
    const last = JSON.parse(stored) as Looked
    return (
        last.sha === sha
        && (!last.missing
            || env.ctx.now().getTime() - Date.parse(last.at) < AGAIN_MS)
    )
}

export function checksFail(
    db: Db,
    appId: string,
    now: Date,
    seen: { command: string; output: string; ending?: Ending | null },
): void {
    const id = checksId(appId)
    const known = getFinding(db, id)
    upsertDetected(
        db,
        appId,
        'prod',
        CHECKS_DETECTOR,
        {
            kind: CHECKS_KIND,
            subject: CHECKS_SUBJECT,
            severity: 'high',
            title: 'Get its own checks to pass again',
            detail: "The app's own checks fail on its current version, before any change. Find why and repair the app so that they pass. The checks say what the app must do: never change, skip or weaken one, nor how they are run. Ask when a check itself is wrong.",
            evidence: { command: seen.command, output: tail(seen.output, 40) },
            fix: 'agent',
        },
        now,
        new Set([id]),
    )
    patchChange(
        db,
        id,
        seen.ending ?
            {
                what: 'Get its own checks to run here',
                why: "The app's own checks could not be run here, so no change can be proven until they can.",
            }
        :   {
                what: 'Get its own checks to pass again',
                why: "The app's own checks fail as it is now, so no change can be proven until they pass.",
            },
    )
    if (known?.state === 'resolved') {
        db.query('UPDATE findings SET attempts = 0 WHERE id = ?').run(id)
        patchChange(db, id, { failure: null, failureNext: null })
    }
    const found = getFinding(db, id)
    if (seen.ending && found?.state === 'open') {
        transition(db, id, 'needs_you', { actor: 'runner', now })
        patchChange(db, id, {
            failure: seen.ending.failure,
            failureNext: seen.ending.failureNext ?? null,
        })
    }
    if (known?.state !== getFinding(db, id)?.state) recordState(db, id, now)
}

export const checksPass = (db: Db, appId: string, now: Date): void =>
    void (
        checksRepair(db, appId)
        && resolveMissing(db, appId, CHECKS_DETECTOR, new Set(), now)
    )

// What earlier versions stopped for checks that already failed goes back in line behind their repair.
function takeBack(db: Db, appId: string, now: Date): void {
    const rows = db
        .query<{ id: string }, [string, string]>(
            `SELECT f.id FROM findings f JOIN changes c ON c.id = f.id
             WHERE f.app_id = ? AND f.state = 'needs_you' AND f.hold = 0 AND f.intent IS NULL AND c.failure = ?`,
        )
        .all(appId, ENDINGS.alreadyFailing.failure)
    for (const { id } of rows) {
        transition(db, id, 'open', {
            actor: 'runner',
            now,
            patch: { attempts: 0 },
        })
        patchChange(db, id, { failure: null, failureNext: null })
        recordState(db, id, now)
    }
}

async function look(env: FixEnv, app: App): Promise<void> {
    const { db, ctx } = env
    const dir = join(env.home, 'desks', 'checks', app.id)
    const { baseRef } = await syncClone(env, app, dir, { look: true })
    const sha = await commitOf(env, dir, baseRef)
    if (!sha || isKnown(env, app.id, sha)) return
    const last = JSON.parse(
        getMeta(db, stateKey(app.id)) ?? 'null',
    ) as Looked | null
    const done = (missing = false): void =>
        setMeta(
            db,
            stateKey(app.id),
            JSON.stringify({ sha, at: ctx.now().toISOString(), missing }),
        )
    const { repo } = await loadConfigs(ctx, app, env.configDir)
    const limits = await resolveFixLimits(ctx, app, env.configDir)
    const timeout = limits.proofTimeoutMinutes * 60_000
    const sandbox = await sandboxActive(env)
    await detachAt(env, dir, sha)
    await layTree(env, dir, sha, 'all')
    await prepareFlake(env, app, dir, sandbox)
    const still = stillOf(dir)
    const command = await detectProof(ctx, still, repo.verify, app.stacks)
    const strong = command.strength === 'strong'
    noteOwnChecks(db, app.id, strong)
    if (command.strength === 'none') return done()
    // A change of ours was checked before it went online.
    const ours = db
        .query('SELECT 1 FROM findings WHERE app_id = ? AND merged_sha = ?')
        .get(app.id, sha)
    if (ours && !checksRepair(db, app.id)) return done()
    const install = await installDependencies(
        cloneCtx(env, { network: true, sandbox }),
        dir,
        timeout,
        app.stacks,
        still,
    )
    if (install && !install.ok) return
    const run = await runProof(
        cloneCtx(env, { network: false, sandbox }),
        command,
        dir,
        timeout,
    )
    if (env.signal?.aborted) return
    const missing = run.ok ? null : missingIn(run.output)
    if (strong && run.ok) noteOwnChecks(db, app.id, run.passed !== 0)
    if (strong && !missing && !(run.ok && run.passed === 0))
        noteTried(db, app.id, 'checks', run.ok, ctx.now())
    // The program is here now: what still fails is the app's to repair.
    const found = getFinding(db, checksId(app.id))
    if (last?.missing && !missing && !run.ok && found?.state === 'needs_you') {
        transition(db, found.id, 'open', { actor: 'runner', now: ctx.now() })
        patchChange(db, found.id, { failure: null, failureNext: null })
    }
    if (run.ok) checksPass(db, app.id, ctx.now())
    else if (!checksRepair(db, app.id))
        checksFail(db, app.id, ctx.now(), {
            command: displayCommand(command.argv),
            output: run.output,
            ending: missing ? missingProgram(missing) : null,
        })
    done(missing !== null)
}

export async function lookAtChecks(env: FixEnv, only?: string): Promise<void> {
    const apart = await sandboxActive(env)
    if (await sandboxRefusal(env)) return
    for (const app of listApps(env.db)) {
        if (only && app.id !== only) continue
        if (!app.focus || isPaused(env.db, app.id)) continue
        takeBack(env.db, app.id, env.ctx.now())
        if (!apart && !checksRepair(env.db, app.id)) continue
        const lock = acquireLock(
            `${env.home}/work/${app.id}.lock`,
            env.ctx.now(),
        )
        if (!lock) continue
        try {
            await look(env, app)
        } catch (error) {
            env.ctx.log(
                'warn',
                `${app.id}: its checks could not be run: ${(error as Error).message}`,
            )
        } finally {
            lock.release()
        }
    }
}
