import { join } from 'node:path'
import { runRecorded } from '../agent/record.ts'
import { UserError } from '../core/errors.ts'
import { recordEvent } from '../core/events.ts'
import { getFinding, transition, upsertDetected } from '../core/finding.ts'
import { repairsBehind } from '../core/online.ts'
import { parkAi } from '../core/allowance.ts'
import { setMeta } from '../core/meta.ts'
import { loadConfigs } from '../core/policy.ts'
import type { App } from '../core/registry.ts'
import type { ReviewSettings } from '../core/settings.ts'
import type { Severity } from '../core/types.ts'
import { loadGlobalSettings } from '../daemon/global.ts'
import { detachAt, syncClone } from '../fix/clone.ts'
import { isPaused } from '../fix/eligibility.ts'
import type { FixEnv } from '../fix/env.ts'
import { prepareFlake } from '../fix/flake.ts'
import { layStill, layTree } from '../fix/folder.ts'
import { gitOut, readOwner, stillOf } from '../fix/git.ts'
import { engineReady } from '../agent/select.ts'
import { parkedUntil } from '../fix/attempt.ts'
import { acquireLock } from '../fix/lock.ts'
import { installDependencies } from '../fix/install.ts'
import { detectProof, displayCommand, runProof, tail } from '../fix/proof.ts'
import { cloneCtx, sandboxActive, sandboxRefusal } from '../fix/sandbox.ts'
import { runCheck } from './check.ts'
import { type Candidate, dedupe, detectorOf } from './dedupe.ts'
import { type Dossier, buildDossier } from './dossier.ts'
import { capItems, ground, totalDropped } from './grounding.ts'
import { unchangedKey, waitingOf } from './schedule.ts'
import { subjectOf } from './identity.ts'
import { PROMPTS, REVIEW_SCHEMA, reviewPrompt } from './prompts.ts'
import { finishReview, spentThisMonth, startReview } from './store.ts'
import {
    CAPS,
    FINDING_KIND,
    type Drops,
    type ReviewItem,
    type ReviewKind,
} from './types.ts'

export type ReviewOutcome = {
    status: 'ok' | 'failed' | 'limited' | 'refused' | 'unchanged' | 'dry'
    reason: string | null
    reviewId: number | null
    kept: number
    dropped: number
    drops: Drops
    costUsd: number
    dossier?: string
    prompt?: string
}

const refused = (reason: string): ReviewOutcome => ({
    status: 'refused',
    reason,
    reviewId: null,
    kept: 0,
    dropped: 0,
    drops: {},
    costUsd: 0,
})

export { parkedUntil }

export function reviewDir(env: FixEnv, app: App): string {
    return join(env.home, 'review', app.id)
}

export function budgetLeft(
    env: FixEnv,
    settings: ReviewSettings,
): { left: number; spent: number } {
    const spent = spentThisMonth(env.db, env.ctx.now())
    return { spent, left: settings.budgetUsdPerMonth - spent }
}

function severityOf(
    env: FixEnv,
    appId: string,
    kind: ReviewKind,
    item: ReviewItem,
): Severity {
    if (kind === 'ideas') return 'info'
    if (item.severity === 'low' || item.severity === 'info') return 'low'
    if (item.severity === 'medium') return 'medium'
    const corroborated = env.db
        .query<{ n: number }, [string, string, string]>(
            `SELECT COUNT(*) AS n FROM findings
             WHERE app_id = ? AND watcher != 'review'
               AND state IN ('open', 'queued', 'fixing', 'proposed', 'needs_you', 'gave_up')
               AND (instr(subject, ?) > 0 OR instr(evidence, ?) > 0)`,
        )
        .get(appId, item.file, item.file)
    return (corroborated?.n ?? 0) > 0 ? 'high' : 'medium'
}

function store(
    env: FixEnv,
    app: App,
    kind: ReviewKind,
    candidates: Candidate[],
    reviewId: number,
    model: string,
    behind: Set<string>,
): number {
    const now = env.ctx.now()
    return env.db.transaction(() => {
        let count = 0
        for (const { item, id, reopen } of candidates) {
            const evidence = {
                file: item.file,
                lineStart: item.lineStart,
                lineEnd: item.lineEnd,
                quote: item.quote,
                size: item.size,
                why: item.why,
                ...(item.where ? { where: item.where } : {}),
                ...(item.check ? { check: item.check } : {}),
                reviewId,
                model,
                promptVersion: PROMPTS[kind].version,
            }
            const said = [item.why, item.where].filter(Boolean).join(' ')
            const detail = `${said}\n\n${item.file}:${item.lineStart}-${item.lineEnd}, rough size: ${item.size}`
            const fixKind = kind === 'ideas' ? 'feature' : 'agent'
            if (reopen) {
                env.db
                    .query(
                        `UPDATE findings SET title = ?, detail = ?, evidence = ?, severity = ?, fix = ?, last_seen = ? WHERE id = ?`,
                    )
                    .run(
                        item.title,
                        detail,
                        JSON.stringify(evidence),
                        severityOf(env, app.id, kind, item),
                        fixKind,
                        now.toISOString(),
                        id,
                    )
                transition(env.db, id, 'open', {
                    actor: 'watcher',
                    now,
                    action: 'reappeared',
                    detail: { review: reviewId },
                })
            } else {
                const created = upsertDetected(
                    env.db,
                    app.id,
                    'review',
                    detectorOf(kind),
                    {
                        kind: FINDING_KIND[kind],
                        subject: subjectOf(item.file, item.quote),
                        severity: severityOf(env, app.id, kind, item),
                        title: item.title
                            .replace(/\s+/g, ' ')
                            .trim()
                            .slice(0, 200),
                        detail,
                        evidence,
                        fix: fixKind,
                    },
                    now,
                    behind,
                )
                if (created.id !== id)
                    throw new Error('a review finding got an unexpected id')
            }
            if (!getFinding(env.db, id)) throw new Error('finding not stored')
            count++
        }
        return count
    })()
}

// What the app itself says is broken, for the hunt to start from.
async function ownErrors(
    env: FixEnv,
    app: App,
    dir: string,
    head: string,
): Promise<string> {
    if (await sandboxRefusal(env)) return ''
    const { repo } = await loadConfigs(env.ctx, app, env.configDir)
    const sandbox = await sandboxActive(env)
    const timeout = 5 * 60_000
    await layTree(env, dir, head, 'all')
    await prepareFlake(env, app, dir, sandbox)
    const still = stillOf(dir)
    const command = await detectProof(env.ctx, still, repo.verify, app.stacks)
    await installDependencies(
        cloneCtx(env, { network: true, sandbox }),
        dir,
        timeout,
        app.stacks,
        still,
    )
    if (command.strength === 'none') return ''
    const run = await runProof(
        cloneCtx(env, { network: false, sandbox }),
        command,
        dir,
        timeout,
    )
    return run.ok ? '' : (
            `${displayCommand(command.argv)} fails right now:\n${tail(run.output, 30)}`
        )
}

// A claim the app's own code refutes is dropped; one that cannot be run keeps only its lines.
async function checked(
    env: FixEnv,
    dir: string,
    head: string,
    items: ReviewItem[],
    drops: Drops,
): Promise<ReviewItem[]> {
    const kept: ReviewItem[] = []
    if (items.some((item) => item.check) && (await sandboxActive(env)))
        await layTree(env, dir, head, 'keep-ignored')
    for (const item of items) {
        const { check, ...bare } = item
        const result = check ? await runCheck(env, dir, check) : 'not-run'
        if (result === 'absent') drops.refuted = (drops.refuted ?? 0) + 1
        else kept.push(result === 'seen' ? item : bare)
    }
    return kept
}

export async function runReview(
    env: FixEnv,
    app: App,
    kind: ReviewKind,
    options: { dryRun?: boolean; manual?: boolean; since?: string } = {},
): Promise<ReviewOutcome> {
    const { db, ctx } = env
    const settings = (await loadGlobalSettings(ctx, env.configDir)).review
    const dry = options.dryRun ?? false
    if (!dry) {
        const paused = isPaused(db, app.id)
        if (paused) return refused(paused)
        const parked = parkedUntil(env)
        if (parked) return refused(`reviews are parked until ${parked}`)
        if (!(await engineReady(env))) return refused('the AI is not signed in')
        const { left, spent } = budgetLeft(env, settings)
        if (left <= 0)
            return refused(
                `the monthly review budget of ${settings.budgetUsdPerMonth} $ is spent (${spent.toFixed(2)} $ this month)`,
            )
    }
    const lock =
        dry ? null : acquireLock(`${reviewDir(env, app)}.lock`, ctx.now())
    if (!dry && !lock) return refused('another review is running on this app')
    try {
        const dir = reviewDir(env, app)
        const still = dry ? app.path : stillOf(dir)
        const file = PROMPTS[kind]
        let head: string
        let dossier: Dossier
        try {
            if (dry) {
                const own = await readOwner(env, app.path, [
                    'rev-parse',
                    '--verify',
                    'HEAD^{commit}',
                ])
                if (own.code !== 0) throw new Error(own.stderr.trim())
                head = own.stdout.trim()
            } else {
                const { baseRef } = await syncClone(env, app, dir, {
                    look: true,
                })
                head = await gitOut(env, dir, [
                    'rev-parse',
                    '--verify',
                    `${baseRef}^{commit}`,
                ])
                if (head === options.since) {
                    setMeta(
                        db,
                        unchangedKey(app.id, kind),
                        ctx.now().toISOString(),
                    )
                    return {
                        ...refused('the app has not changed'),
                        status: 'unchanged',
                    }
                }
                await detachAt(env, dir, head)
                await layStill(env, dir, head)
            }
            const hunting = kind === 'bugs' && !dry
            dossier = await buildDossier(ctx, db, {
                appId: app.id,
                dir: still,
                ref: head,
                now: ctx.now(),
                ...(kind === 'bugs' ? { history: true } : {}),
                ...(hunting ?
                    { errors: await ownErrors(env, app, dir, head) }
                :   {}),
            })
        } catch (error) {
            if (dry)
                throw new UserError(
                    `cannot read ${app.path} to show what would be sent: ${error instanceof Error ? error.message.split('\n')[0] : String(error)}`,
                )
            const message =
                error instanceof Error ? error.message : String(error)
            const at = ctx.now()
            const failedId = startReview(db, {
                appId: app.id,
                kind,
                now: at,
                headSha: null,
                dossierHash: null,
                dossier: null,
                promptVersion: file.version,
                promptHash: file.hash,
                model: settings.model,
                manual: options.manual ?? false,
            })
            finishReview(db, failedId, {
                now: at,
                status: 'failed',
                costUsd: 0,
                durationMs: 0,
                kept: 0,
                dropped: 0,
                drops: {},
                answer: null,
                error: message,
            })
            recordEvent(db, {
                ts: at.toISOString(),
                appId: app.id,
                findingId: null,
                actor: 'runner',
                action: 'review_finished',
                detail: {
                    review: failedId,
                    kind,
                    status: 'failed',
                    error: message,
                },
            })
            return {
                status: 'failed',
                reason: message,
                reviewId: failedId,
                kept: 0,
                dropped: 0,
                drops: {},
                costUsd: 0,
            }
        }
        const prompt = reviewPrompt(kind, dossier.text, app.rules)
        if (dry)
            return {
                status: 'dry',
                reason: null,
                reviewId: null,
                kept: 0,
                dropped: 0,
                drops: {},
                costUsd: 0,
                dossier: dossier.text,
                prompt,
            }
        const started = ctx.now()
        let paid = 0
        const reviewId = startReview(db, {
            appId: app.id,
            kind,
            now: started,
            headSha: head,
            dossierHash: dossier.hash,
            dossier: dossier.text,
            promptVersion: file.version,
            promptHash: file.hash,
            model: settings.model,
            manual: options.manual ?? false,
        })
        recordEvent(db, {
            ts: started.toISOString(),
            appId: app.id,
            findingId: null,
            actor: 'runner',
            action: 'review_started',
            detail: {
                review: reviewId,
                kind,
                head,
                dossier: dossier.hash,
                prompt: file.hash,
                model: settings.model,
            },
        })
        try {
            return await finishRun()
        } catch (error) {
            const message =
                error instanceof Error ? error.message : String(error)
            finishReview(db, reviewId, {
                now: ctx.now(),
                status: 'failed',
                costUsd: paid,
                durationMs: ctx.now().getTime() - started.getTime(),
                kept: 0,
                dropped: 0,
                drops: {},
                answer: null,
                error: message,
            })
            recordEvent(db, {
                ts: ctx.now().toISOString(),
                appId: app.id,
                findingId: null,
                actor: 'runner',
                action: 'review_finished',
                detail: {
                    review: reviewId,
                    kind,
                    status: 'failed',
                    error: message,
                },
            })
            return {
                status: 'failed',
                reason: message,
                reviewId,
                kept: 0,
                dropped: 0,
                drops: {},
                costUsd: paid,
            }
        }

        async function finishRun(): Promise<ReviewOutcome> {
            const { left } = budgetLeft(env, settings)
            const result = await runRecorded<{ items: unknown[] }>(
                env,
                { appId: app.id, purpose: `review:${kind}` },
                {
                    cwd: still,
                    prompt,
                    schema: REVIEW_SCHEMA,
                    budgetUsd: Math.max(
                        0.01,
                        Math.min(settings.budgetUsdPerRun, left),
                    ),
                    timeoutMs:
                        env.agentTimeoutMs ?? settings.timeoutMinutes * 60_000,
                    access: 'read',
                    model: settings.model,
                },
            )
            paid = result.costUsd
            const finished = ctx.now()
            const durationMs = finished.getTime() - started.getTime()
            const close = (
                status: 'ok' | 'failed' | 'limited',
                extra: {
                    kept?: number
                    drops?: Drops
                    error?: string | null
                } = {},
            ): ReviewOutcome => {
                const drops = extra.drops ?? {}
                const kept = extra.kept ?? 0
                finishReview(db, reviewId, {
                    now: finished,
                    status,
                    costUsd: result.costUsd,
                    durationMs,
                    kept,
                    dropped: totalDropped(drops),
                    drops,
                    answer: result.raw,
                    error: extra.error ?? null,
                })
                recordEvent(db, {
                    ts: finished.toISOString(),
                    appId: app.id,
                    findingId: null,
                    actor: 'runner',
                    action: 'review_finished',
                    detail: {
                        review: reviewId,
                        kind,
                        status,
                        kept,
                        dropped: totalDropped(drops),
                        costUsd: result.costUsd,
                    },
                })
                return {
                    status,
                    reason: extra.error ?? null,
                    reviewId,
                    kept,
                    dropped: totalDropped(drops),
                    drops,
                    costUsd: result.costUsd,
                }
            }
            if (result.limited) {
                const until = parkAi(db, result.limitResetAt, finished)
                return close('limited', {
                    error: `the agent hit its usage limit until ${until}`,
                })
            }
            // Signed out during the look: it is not a look, so it is due again at sign-in.
            if (
                !result.ok
                && (result.done.failure === 'signed-out'
                    || !(await engineReady(env, true)))
            )
                return close('limited', { error: 'the AI is not signed in' })
            if (!result.ok || !result.structured)
                return close('failed', {
                    error: result.error ?? 'the agent failed',
                })
            const drops: Drops = {}
            const grounded = await ground(
                ctx,
                still,
                head,
                kind,
                result.structured.items,
                drops,
            )
            const proven =
                kind === 'bugs' ?
                    await checked(env, dir, head, grounded, drops)
                :   grounded
            const behind = await repairsBehind(db, env.ctx, app)
            const fresh = dedupe(
                db,
                app.id,
                kind,
                proven,
                finished,
                drops,
                behind,
            )
            const candidates = capItems(
                fresh,
                kind,
                drops,
                kind === 'ideas' ?
                    Math.max(0, CAPS.ideas - waitingOf(db, app.id, kind))
                :   CAPS[kind],
            )
            const kept = store(
                env,
                app,
                kind,
                candidates,
                reviewId,
                settings.model,
                behind,
            )
            return close('ok', { kept, drops })
        }
    } finally {
        lock?.release()
    }
}
