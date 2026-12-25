import { join } from 'node:path'
import { mkdirSync } from '../core/disk.ts'
import type { Ctx } from '../core/ctx.ts'
import { engineReady } from '../agent/select.ts'
import { runRecorded } from '../agent/record.ts'
import { recordEvent } from '../core/events.ts'
import {
    type RawFinding,
    fingerprint,
    getFinding,
    resolveMissing,
    upsertDetected,
} from '../core/finding.ts'
import { repairsBehind } from '../core/online.ts'
import { parkAi } from '../core/allowance.ts'
import type { App } from '../core/registry.ts'
import { SEVERITIES, type Severity } from '../core/types.ts'
import { loadGlobalSettings } from '../daemon/global.ts'
import { detachAt, syncClone } from '../fix/clone.ts'
import { isPaused } from '../fix/eligibility.ts'
import type { FixEnv } from '../fix/env.ts'
import { layStill, layTree, takeTree } from '../fix/folder.ts'
import { gitOut, stillOf } from '../fix/git.ts'
import { acquireLock } from '../fix/lock.ts'
import {
    cloneCtx,
    sandboxActive,
    sandboxRefusal,
    scratchDir,
} from '../fix/sandbox.ts'
import { buildDossier } from '../review/dossier.ts'
import { gitAt } from '../review/grounding.ts'
import { subjectOf } from '../review/identity.ts'
import { budgetLeft, parkedUntil } from '../review/run.ts'
import {
    type JobDrops,
    type JobItem,
    JOB_SCHEMA,
    capItems,
    groundItems,
    jobPrompt,
} from './agent.ts'
import { type CheckFinding, execCheck } from './check.ts'
import { REPO_JOBS_DIR, type LoadedJob, ownScripts, trustHash } from './load.ts'
import { expandArg, sha256 } from './parse.ts'
import { finishRun, getState, saveState, startRun } from './store.ts'
import {
    type AgentJob,
    type CheckJob,
    type Job,
    MAX_SEVERITY,
    type JobStatus,
    STRIKES,
} from './types.ts'

export type JobOutcome = {
    status: JobStatus
    reason: string | null
    found: number
    dropped: number
    drops: JobDrops
    costUsd: number
    runId: number | null
    dry?: { argv?: string[]; prompt?: string; dossier?: string }
}

export const detectorIdOf = (name: string): string => `job/${name}`

const refused = (reason: string): JobOutcome => ({
    status: 'refused',
    reason,
    found: 0,
    dropped: 0,
    drops: {},
    costUsd: 0,
    runId: null,
})

function refusedRepo(
    env: FixEnv,
    app: App,
    job: Job,
    reason: string,
    options: { dryRun?: boolean; manual?: boolean },
): JobOutcome {
    if (!options.dryRun && !options.manual) {
        const { db, ctx } = env
        const previous = getState(db, job.name, app.id)
        saveState(db, {
            job: job.name,
            appId: app.id,
            lastRun: ctx.now().toISOString(),
            lastStatus: 'refused',
            lastReason: reason,
            lastFound: previous?.lastFound ?? null,
            failures: previous?.failures ?? 0,
            disabled: previous?.disabled ?? false,
        })
    }
    return refused(reason)
}

export function jobsClone(env: FixEnv, app: App): string {
    return join(env.home, 'jobs', app.id)
}

function noneDir(env: FixEnv, app: App): string {
    const dir = join(env.home, 'jobs-none', app.id)
    mkdirSync(dir, { recursive: true })
    return dir
}

export const jobScratch = (env: FixEnv, app: App): string =>
    scratchDir(env.home, join(env.home, 'jobs-scratch', app.id))

// Made by a command of the job's own place: its earlier runs could have put a link on the way.
export async function openState(
    run: Ctx,
    env: FixEnv,
    job: Job,
    app: App,
    cwd: string,
): Promise<string> {
    const dir = join(jobScratch(env, app), 'home', 'jobs', job.name, app.id)
    await run.exec('mkdir', ['-p', dir], { cwd })
    return dir
}

export function capSeverity(severity: Severity): Severity {
    return SEVERITIES.indexOf(severity) < SEVERITIES.indexOf(MAX_SEVERITY) ?
            MAX_SEVERITY
        :   severity
}

export function checkRaw(job: CheckJob, found: CheckFinding): RawFinding {
    return {
        kind: 'check',
        subject: found.subject,
        severity: capSeverity(found.severity),
        title: found.title,
        detail: `From your job ${job.name}.${found.detail ? `\n\n${found.detail}` : ''}`,
        evidence: {
            job: job.name,
            jobFile: job.hash,
            evidence: found.evidence,
        },
        fix: job.fix ? 'deterministic' : 'manual',
        ...(job.fix ?
            {
                recipe: {
                    commands: [
                        job.fix.map((arg) =>
                            expandArg(arg, {
                                dir:
                                    job.source === 'repo' ?
                                        REPO_JOBS_DIR
                                    :   job.dir,
                            }),
                        ),
                    ],
                    allowedPaths: job.fixPaths,
                    network: false,
                },
            }
        :   {}),
    }
}

function agentRaw(
    job: AgentJob,
    item: JobItem,
    extra: { runId: number; promptHash: string },
): RawFinding {
    return {
        kind: 'agent',
        subject: subjectOf(item.file, item.quote),
        severity: capSeverity(item.severity),
        title: item.title.replace(/\s+/g, ' ').trim().slice(0, 200),
        detail: `From your job ${job.name}.\n\n${item.why}\n\n${item.file}:${item.lineStart}-${item.lineEnd}`,
        evidence: {
            job: job.name,
            jobFile: job.hash,
            promptHash: extra.promptHash,
            file: item.file,
            lineStart: item.lineStart,
            lineEnd: item.lineEnd,
            quote: item.quote,
            run: extra.runId,
        },
        fix: 'agent',
    }
}

function recordFindings(
    env: FixEnv,
    app: App,
    job: Job,
    raws: RawFinding[],
    options: { resolve: boolean; behind: Set<string>; held?: string[] },
): { ids: string[]; dismissed: number } {
    const { db } = env
    const now = env.ctx.now()
    const detector = detectorIdOf(job.name)
    return db.transaction(() => {
        const seen = new Set<string>()
        let dismissed = 0
        for (const subject of options.held ?? [])
            seen.add(fingerprint(app.id, detector, 'check', subject))
        for (const raw of raws) {
            const id = fingerprint(app.id, detector, raw.kind, raw.subject)
            const existing = getFinding(db, id)
            if (
                existing?.state === 'dismissed'
                && (existing.dismissUntil === null
                    || Date.parse(existing.dismissUntil) > now.getTime())
            ) {
                dismissed++
                seen.add(id)
                continue
            }
            const stored = upsertDetected(
                db,
                app.id,
                'jobs',
                detector,
                raw,
                now,
                options.behind,
            )
            seen.add(stored.id)
        }
        if (options.resolve) resolveMissing(db, app.id, detector, seen, now)
        return { ids: [...seen], dismissed }
    })()
}

function conclude(
    env: FixEnv,
    app: App,
    job: Job,
    runId: number,
    started: Date,
    outcome: Omit<JobOutcome, 'runId'>,
    answer?: string,
): JobOutcome {
    const { db, ctx } = env
    const now = ctx.now()
    finishRun(db, runId, {
        now,
        status: outcome.status,
        reason: outcome.reason,
        found: outcome.found,
        drops: outcome.drops,
        costUsd: outcome.costUsd,
        durationMs: now.getTime() - started.getTime(),
        answer,
    })
    const previous = getState(db, job.name, app.id)
    const broken = outcome.status === 'broken'
    const failures = broken ? (previous?.failures ?? 0) + 1 : 0
    const disabled = broken && failures >= STRIKES
    saveState(db, {
        job: job.name,
        appId: app.id,
        lastRun: now.toISOString(),
        lastStatus: outcome.status,
        lastReason: outcome.reason,
        lastFound: outcome.found,
        failures:
            outcome.status === 'limited' ? (previous?.failures ?? 0) : failures,
        disabled: disabled || (previous?.disabled ?? false),
    })
    if (broken && (failures === 1 || disabled)) {
        const line = `job ${job.name} is broken: ${outcome.reason}${disabled ? ` (switched off after ${STRIKES} failures in a row: maintain jobs retry ${job.name})` : ''}`
        ctx.log('warn', line)
        recordEvent(db, {
            ts: now.toISOString(),
            appId: app.id,
            findingId: null,
            actor: 'runner',
            action: 'job_broken',
            detail: { job: job.name, reason: outcome.reason, disabled },
        })
    }
    recordEvent(db, {
        ts: now.toISOString(),
        appId: app.id,
        findingId: null,
        actor: 'runner',
        action: 'job_finished',
        detail: {
            job: job.name,
            run: runId,
            status: outcome.status,
            found: outcome.found,
            dropped: outcome.dropped,
            costUsd: outcome.costUsd,
        },
    })
    return { ...outcome, runId }
}

async function prepare(
    env: FixEnv,
    app: App,
    runs: boolean,
): Promise<{ dir: string; still: string; head: string }> {
    const dir = jobsClone(env, app)
    const { baseRef } = await syncClone(env, app, dir, { look: true })
    const head = await gitOut(env, dir, [
        'rev-parse',
        '--verify',
        `${baseRef}^{commit}`,
    ])
    await detachAt(env, dir, head)
    if (runs) await layTree(env, dir, head, 'all')
    else await layStill(env, dir, head)
    return { dir, still: stillOf(dir), head }
}

async function verifyRepoJob(
    env: FixEnv,
    loaded: LoadedJob,
    dir: string,
): Promise<string | null> {
    const { job } = loaded
    if (job.source !== 'repo') return null
    const base = join(dir, REPO_JOBS_DIR)
    const text = await env.ctx.readFile(join(base, `${job.name}.toml`))
    if (text === null)
        return `the job file is not on the default branch of ${job.name}'s repo yet`
    if (job.kind === 'agent') {
        const prompt = await env.ctx.readFile(join(base, job.prompt))
        if (prompt === null)
            return 'the prompt file is not on the default branch yet'
    }
    const hash = await trustHash(env.ctx, base, job, text)
    return hash === job.hash ?
            null
        :   'the job file on the default branch is not the one you trusted: run maintain jobs lint, then trust it again'
}

export function dueReason(loaded: LoadedJob): string | null {
    if (loaded.trust === 'untrusted')
        return 'a job proposed by the repo waits until you trust it'
    if (loaded.trust === 'changed')
        return 'the job file changed since you trusted it: trust it again'
    return null
}

export async function runJob(
    env: FixEnv,
    loaded: LoadedJob,
    app: App,
    options: { dryRun?: boolean; manual?: boolean } = {},
): Promise<JobOutcome> {
    const { db, ctx } = env
    const { job } = loaded
    const dry = options.dryRun ?? false
    if (!dry) {
        const waiting = dueReason(loaded)
        if (waiting) return refused(waiting)
        const paused = isPaused(db, app.id)
        if (paused) return refused(paused)
        const state = getState(db, job.name, app.id)
        if (state?.disabled)
            return refused(
                `the job is switched off after ${STRIKES} failures in a row: maintain jobs retry ${job.name}`,
            )
        if (job.kind === 'check') {
            const unsafe = await sandboxRefusal(env)
            if (unsafe) return refused(unsafe)
        }
        if (job.kind === 'agent') {
            const parked = parkedUntil(env)
            if (parked) return refused(`agents are parked until ${parked}`)
            if (!(await engineReady(env)))
                return refused('the AI is not signed in')
            const settings = (await loadGlobalSettings(ctx, env.configDir))
                .review
            const { left, spent } = budgetLeft(env, settings)
            if (left <= 0)
                return refused(
                    `the monthly budget of ${settings.budgetUsdPerMonth} $ is spent (${spent.toFixed(2)} $ this month)`,
                )
        }
    }
    const lock = acquireLock(`${jobsClone(env, app)}.lock`, ctx.now())
    if (!lock) return refused('another job is running on this app')
    try {
        return job.kind === 'check' ?
                await runCheck(env, loaded, job, app, options)
            :   await runAgentJob(env, loaded, job, app, options)
    } finally {
        lock.release()
    }
}

function argvOf(job: CheckJob, dir: string): string[] {
    return job.run.map((arg) => expandArg(arg, { dir }))
}

async function runCheck(
    env: FixEnv,
    loaded: LoadedJob,
    job: CheckJob,
    app: App,
    options: { dryRun?: boolean; manual?: boolean },
): Promise<JobOutcome> {
    const { db, ctx } = env
    const dry = options.dryRun ?? false
    let cwd: string
    let still = ''
    let head: string | null = null
    let jobDir = job.dir
    const failed = (reason: string): JobOutcome => {
        if (dry) throw new Error(reason)
        const at = ctx.now()
        const runId = startRun(db, {
            job: job.name,
            kind: 'check',
            appId: app.id,
            now: at,
            fileHash: job.hash,
            promptHash: null,
            headSha: head,
            model: null,
            manual: options.manual ?? false,
        })
        return conclude(env, app, job, runId, at, {
            status: 'broken',
            reason,
            found: 0,
            dropped: 0,
            drops: {},
            costUsd: 0,
        })
    }
    if (job.cwd === 'repo') {
        try {
            const prepared = await prepare(env, app, true)
            cwd = prepared.dir
            still = prepared.still
            head = prepared.head
        } catch (error) {
            return failed(
                `the tool could not get a clean copy of the repo: ${error instanceof Error ? error.message : String(error)}`,
            )
        }
        const mismatch = await verifyRepoJob(env, loaded, still)
        if (mismatch) return refusedRepo(env, app, job, mismatch, options)
        if (job.source === 'repo') jobDir = join(cwd, REPO_JOBS_DIR)
    } else cwd = noneDir(env, app)
    const argv = argvOf(job, jobDir)
    if (dry)
        return {
            status: 'ok',
            reason: null,
            found: 0,
            dropped: 0,
            drops: {},
            costUsd: 0,
            runId: null,
            dry: { argv },
        }
    const started = ctx.now()
    const runId = startRun(db, {
        job: job.name,
        kind: 'check',
        appId: app.id,
        now: started,
        fileHash: job.hash,
        promptHash: null,
        headSha: head,
        model: null,
        manual: options.manual ?? false,
    })
    const sandbox = await sandboxActive(env)
    const run = cloneCtx(env, {
        network: job.network,
        sandbox,
        scratch: jobScratch(env, app),
        files: ownScripts(env.configDir, argv),
    })
    const outcome = await execCheck(run, job, argv, {
        cwd,
        env: {
            MAINTAIN_JOB: job.name,
            MAINTAIN_APP: app.id,
            MAINTAIN_STATE: await openState(run, env, job, app, cwd),
        },
    })
    let result = outcome
    if (job.cwd === 'repo') {
        const was = await gitOut(env, cwd, ['rev-parse', `${head}^{tree}`])
        const now = await takeTree(env, cwd, was).catch(() => null)
        if (now !== was)
            result = {
                status: 'broken',
                reason: 'it changed files in the repository, which a check may not do',
            }
    }
    if (result.status === 'broken')
        return conclude(env, app, job, runId, started, {
            status: 'broken',
            reason: result.reason,
            found: 0,
            dropped: 0,
            drops: {},
            costUsd: 0,
        })
    const findings = result.status === 'findings' ? result.findings : []
    recordFindings(
        env,
        app,
        job,
        findings.map((found) => checkRaw(job, found)),
        {
            resolve: true,
            behind: await repairsBehind(env.db, env.ctx, app),
            held: result.status === 'findings' ? result.overflow : [],
        },
    )
    const drops: JobDrops =
        result.status === 'findings' && result.dropped > 0 ?
            { cap: result.dropped }
        :   {}
    return conclude(env, app, job, runId, started, {
        status: findings.length > 0 ? 'findings' : 'green',
        reason: null,
        found: findings.length,
        dropped: Object.values(drops).reduce((n, v) => n + v, 0),
        drops,
        costUsd: 0,
    })
}

async function runAgentJob(
    env: FixEnv,
    loaded: LoadedJob,
    job: AgentJob,
    app: App,
    options: { dryRun?: boolean; manual?: boolean },
): Promise<JobOutcome> {
    const { db, ctx } = env
    const dry = options.dryRun ?? false
    let dir: string
    let head: string
    try {
        const prepared = await prepare(env, app, false)
        dir = prepared.still
        head = prepared.head
    } catch (error) {
        if (dry) throw error
        const at = ctx.now()
        const runId = startRun(db, {
            job: job.name,
            kind: 'agent',
            appId: app.id,
            now: at,
            fileHash: job.hash,
            promptHash: null,
            headSha: null,
            model: job.model,
            manual: options.manual ?? false,
        })
        return conclude(env, app, job, runId, at, {
            status: 'broken',
            reason: `the tool could not get a clean copy of the repo: ${error instanceof Error ? error.message : String(error)}`,
            found: 0,
            dropped: 0,
            drops: {},
            costUsd: 0,
        })
    }
    const mismatch = await verifyRepoJob(env, loaded, dir)
    if (mismatch) return refusedRepo(env, app, job, mismatch, options)
    const base = job.source === 'repo' ? join(dir, REPO_JOBS_DIR) : job.dir
    const question = (await ctx.readFile(join(base, job.prompt))) ?? ''
    const promptHash = sha256(question)
    const dossier = await buildDossier(ctx, db, {
        appId: app.id,
        dir,
        ref: head,
        now: ctx.now(),
    })
    const prompt = jobPrompt(job, question, dossier.text, app.rules)
    if (dry)
        return {
            status: 'ok',
            reason: null,
            found: 0,
            dropped: 0,
            drops: {},
            costUsd: 0,
            runId: null,
            dry: { prompt, dossier: dossier.text },
        }
    const started = ctx.now()
    const runId = startRun(db, {
        job: job.name,
        kind: 'agent',
        appId: app.id,
        now: started,
        fileHash: job.hash,
        promptHash,
        headSha: head,
        model: job.model,
        manual: options.manual ?? false,
    })
    let paid = 0
    try {
        const settings = (await loadGlobalSettings(ctx, env.configDir)).review
        const { left } = budgetLeft(env, settings)
        const result = await runRecorded<{ items: unknown[] }>(
            env,
            { appId: app.id, purpose: `job:${job.name}` },
            {
                cwd: dir,
                prompt,
                schema: JOB_SCHEMA,
                budgetUsd: Math.max(0.01, Math.min(job.budgetUsdPerRun, left)),
                timeoutMs:
                    env.agentTimeoutMs ?? settings.timeoutMinutes * 60_000,
                access: 'read',
                model: job.model,
            },
        )
        paid = result.costUsd
        const finish = (
            status: JobStatus,
            extra: {
                reason?: string
                found?: number
                drops?: JobDrops
            } = {},
        ): JobOutcome => {
            const drops = extra.drops ?? {}
            return conclude(
                env,
                app,
                job,
                runId,
                started,
                {
                    status,
                    reason: extra.reason ?? null,
                    found: extra.found ?? 0,
                    dropped: Object.values(drops).reduce((n, v) => n + v, 0),
                    drops,
                    costUsd: result.costUsd,
                },
                result.raw,
            )
        }
        if (result.limited) {
            const until = parkAi(db, result.limitResetAt, ctx.now())
            return finish('limited', {
                reason: `the agent hit its usage limit until ${until}`,
            })
        }
        if (!result.ok || !result.structured)
            return finish('broken', {
                reason: result.error ?? 'the agent failed',
            })
        const drops: JobDrops = {}
        const grounded = await groundItems(
            gitAt(ctx, dir),
            head,
            job,
            result.structured.items,
            drops,
        )
        const items = capItems(grounded, drops)
        const stored = recordFindings(
            env,
            app,
            job,
            items.map((item) => agentRaw(job, item, { runId, promptHash })),
            {
                resolve: false,
                behind: await repairsBehind(env.db, env.ctx, app),
            },
        )
        if (stored.dismissed > 0) drops.dismissed = stored.dismissed
        return finish(items.length > 0 ? 'findings' : 'ok', {
            found: items.length - stored.dismissed,
            drops,
        })
    } catch (error) {
        return conclude(env, app, job, runId, started, {
            status: 'broken',
            reason: error instanceof Error ? error.message : String(error),
            found: 0,
            dropped: 0,
            drops: {},
            costUsd: paid,
        })
    }
}
