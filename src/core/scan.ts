import { isCopy } from './copies.ts'
import type { Ctx } from './ctx.ts'
import type { Db } from './db.ts'
import type { Detector, Known } from './detector.ts'
import {
    type RawFinding,
    fingerprint,
    resolveMissing,
    resolveSuperseded,
    upsertDetected,
} from './finding.ts'
import { safeGit } from './git.ts'
import { keepInside } from './inside.ts'
import {
    adopt,
    refreshApp,
    savedOnly,
    waitsToRetry,
    repairsBehind,
} from './online.ts'
import { type App, listApps, ownFolder } from './registry.ts'
import { FIXES, SEVERITIES, type Watcher } from './types.ts'

export type ScanOptions = {
    detectors: Detector[]
    watchers?: Watcher[]
    timeoutMs?: number
    // With it, the app is looked at as it is online, or as it was last saved; without, `app.path` is read as it is.
    home?: string
    // The caller has just brought the copy up to date.
    refreshed?: boolean
}

export type RunSummary = {
    appId: string
    detector: string
    watcher: Watcher
    ok: boolean
    found: number
    error: string | null
    skipped: string | null
}

export function missingTool(error: string): string | null {
    const line = error.split('\n')[0] ?? ''
    return (
        /Executable not found in \$PATH: "([^"]+)"/.exec(line)?.[1]
        ?? /^([\w.-]+) is not installed/.exec(line)?.[1]
        ?? null
    )
}

const DEFAULT_TIMEOUT_MS = 120_000
const QUIET_DAYS = 30

async function quietSideRepo(ctx: Ctx, app: App): Promise<boolean> {
    if (app.remote !== null || app.tier !== 'side') return false
    try {
        const result = await safeGit(ctx, app.path, [
            'log',
            '-1',
            '--format=%ct',
            app.defaultBranch,
        ])
        const seconds = Number(result.stdout.trim())
        if (result.code !== 0 || !Number.isFinite(seconds) || seconds <= 0)
            return false
        return ctx.now().getTime() - seconds * 1000 >= QUIET_DAYS * 86_400_000
    } catch {
        return false
    }
}

function validate(detector: Detector, raw: RawFinding): void {
    const where = `${detector.id} reported`
    if (!raw.kind || !raw.subject)
        throw new Error(`${where} a finding without kind or subject`)
    if (!SEVERITIES.includes(raw.severity))
        throw new Error(`${where} an unknown severity "${raw.severity}"`)
    if (!FIXES.includes(raw.fix))
        throw new Error(`${where} an unknown fix "${raw.fix}"`)
}

function withTimeout<T>(
    promise: Promise<T>,
    ms: number,
    what: string,
): Promise<T> {
    let timer: Timer
    const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(
            () => reject(new Error(`${what} timed out after ${ms} ms`)),
            ms,
        )
    })
    return Promise.race([promise, timeout]).finally(() => clearTimeout(timer))
}

async function seenApp(
    db: Db,
    ctx: Ctx,
    { home, refreshed }: ScanOptions,
    app: App,
): Promise<App | null> {
    if (!home) return app
    const adopted = await adopt(db, ctx, home, app)
    if (!adopted) return null
    if (isCopy(home, adopted.path)) {
        if (refreshed || waitsToRetry(db, ctx, adopted.id)) return adopted
        await refreshApp(db, ctx, adopted)
        return listApps(db).find((a) => a.id === adopted.id) ?? adopted
    }
    try {
        return await savedOnly(ctx, home, adopted)
    } catch (error) {
        ctx.log('warn', `${app.id}: ${(error as Error).message.slice(0, 200)}`)
        return null
    }
}

export async function scan(
    db: Db,
    ctx: Ctx,
    apps: App[],
    options: ScanOptions,
): Promise<RunSummary[]> {
    const summaries: RunSummary[] = []
    for (const given of apps) {
        const app = await seenApp(db, ctx, options, given)
        if (!app) continue
        const own = ownFolder(db, app.id) ?? given.path
        const inApp = keepInside(ctx, app.path)
        const behind = await repairsBehind(db, ctx, app)
        let quiet: boolean | undefined
        for (const detector of options.detectors) {
            if (
                options.watchers
                && !options.watchers.includes(detector.watcher)
            )
                continue
            if (!detector.applies(app)) continue
            if (detector.active && !(await detector.active(app, inApp))) {
                resolveMissing(db, app.id, detector.id, new Set(), ctx.now())
                continue
            }
            if (quiet === undefined) quiet = await quietSideRepo(ctx, app)
            summaries.push(
                await runDetector(
                    db,
                    ctx,
                    detector.ofFolder ? { ...app, path: own } : app,
                    detector,
                    options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
                    quiet,
                    detector.ofFolder ? undefined : behind,
                ),
            )
        }
    }
    return summaries
}

async function runDetector(
    db: Db,
    ctx: Ctx,
    app: App,
    detector: Detector,
    timeoutMs: number,
    quiet: boolean,
    behind: Set<string> | undefined,
): Promise<RunSummary> {
    const startedAt = ctx.now()
    const runId = Number(
        db
            .query(
                'INSERT INTO runs (app_id, watcher, detector, started_at) VALUES (?, ?, ?, ?)',
            )
            .run(app.id, detector.watcher, detector.id, startedAt.toISOString())
            .lastInsertRowid,
    )
    const summary: RunSummary = {
        appId: app.id,
        detector: detector.id,
        watcher: detector.watcher,
        ok: false,
        found: 0,
        error: null,
        skipped: null,
    }
    try {
        const reported = await withTimeout(
            detector.run(app, keepInside(ctx, app.path), knownFor(db, app)),
            timeoutMs,
            detector.id,
        )
        for (const raw of reported) validate(detector, raw)
        if (quiet && detector.watcher !== 'security')
            for (const raw of reported) {
                if (raw.severity === 'info') continue
                const was = raw.severity
                raw.severity = 'info'
                if (typeof raw.evidence === 'object' && raw.evidence)
                    Object.assign(raw.evidence, { cappedFrom: was })
            }
        const now = ctx.now()
        db.transaction(() => {
            const seen = new Set<string>()
            for (const raw of reported) {
                const id = fingerprint(
                    app.id,
                    detector.id,
                    raw.kind,
                    raw.subject,
                )
                if (seen.has(id)) continue
                seen.add(id)
                upsertDetected(
                    db,
                    app.id,
                    detector.watcher,
                    detector.id,
                    raw,
                    now,
                    behind,
                )
                if (raw.replaces)
                    resolveSuperseded(
                        db,
                        app.id,
                        detector.id,
                        raw.replaces,
                        id,
                        raw.title,
                        now,
                    )
            }
            resolveMissing(db, app.id, detector.id, seen, now)
            summary.found = seen.size
        })()
        summary.ok = true
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        const tool = missingTool(message)
        if (tool) {
            summary.ok = true
            summary.skipped = `${tool} is not installed`
            summary.error = summary.skipped
        } else {
            summary.error = message
            ctx.log('warn', `${detector.id} on ${app.id}: ${summary.error}`)
        }
    }
    db.query(
        'UPDATE runs SET finished_at = ?, ok = ?, error = ?, found = ? WHERE id = ?',
    ).run(
        ctx.now().toISOString(),
        summary.ok ? 1 : 0,
        summary.error,
        summary.ok && !summary.skipped ? summary.found : null,
        runId,
    )
    return summary
}

function knownFor(db: Db, app: App): Known {
    const covered = new Map<string, string>()
    const rows = db
        .query<{ subject: string; evidence: string }, [string]>(
            `SELECT subject, evidence FROM findings
             WHERE app_id = ? AND detector = 'security/vuln'
               AND state NOT IN ('dismissed', 'resolved')`,
        )
        .all(app.id)
    for (const row of rows) {
        const { packages } = JSON.parse(row.evidence) as {
            packages?: { name: string; installed: string }[]
        }
        for (const pkg of packages ?? [])
            covered.set(`${pkg.name}@${pkg.installed}`, row.subject)
    }
    return {
        vulnerable: (name, version) =>
            covered.get(`${name}@${version}`) ?? null,
    }
}
