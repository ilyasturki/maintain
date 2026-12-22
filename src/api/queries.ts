import { loadProdConfig } from '../core/prod-config.ts'
import type { Detector } from '../core/detector.ts'
import { listAttempts } from '../core/attempts.ts'
import type { Engine } from '../agent/engine.ts'
import type { Ctx } from '../core/ctx.ts'
import type { Db } from '../core/db.ts'
import { UsageError, UserError } from '../core/errors.ts'
import { type Finding, getFinding } from '../core/finding.ts'
import { isGloballyPaused } from '../core/meta.ts'
import { ConfigError } from '../core/errors.ts'
import { compareRanked } from '../core/rank.ts'
import { DEFAULT_POLICY, resolvePolicy } from '../core/policy.ts'
import { type Effective, effective, loadAppSettings } from '../core/settings.ts'
import { loadGlobalSettings } from '../daemon/global.ts'
import type { Runner } from '../daemon/runner.ts'
import { type App, listApps, requireApp } from '../core/registry.ts'
import {
    ACTIVE_STATES,
    ACTORS,
    type Actor,
    SEVERITIES,
    STATES,
    type Severity,
    WATCHERS,
    type Json,
    type Policy,
    type Watcher,
} from '../core/types.ts'
import { DETECTORS } from '../detectors/index.ts'
import { matchesAutoMerge } from '../fix/eligibility.ts'
import { daemonState } from './now.ts'
import { nextRun } from './schedule.ts'
import type {
    AppDetail,
    AttentionRow,
    Forecast,
    Disabled,
    AppSummary,
    EventRecord,
    FindingDetail,
    FindingFilters,
    FindingSummary,
    InboxItem,
    InboxResponse,
    Proof,
    SeverityCounts,
    StatusResponse,
    WatcherStatus,
} from './types.ts'

export type QueryEnv = {
    db: Db
    ctx: Ctx
    configDir: string
    version: string
    home: string
    engine?: Engine
    runner?:
        | (Pick<Runner, 'nudge' | 'working'> & Partial<Pick<Runner, 'workNow'>>)
        | null
    detectors?: Detector[]
    erase?: () => void
}

export function emptyCounts(): SeverityCounts {
    return { critical: 0, high: 0, medium: 0, low: 0, info: 0 }
}

function countsFor(db: Db, appId?: string): SeverityCounts {
    const counts = emptyCounts()
    const marks = ACTIVE_STATES.map(() => '?').join(', ')
    const rows = db
        .query<{ severity: keyof SeverityCounts; n: number }, string[]>(
            `SELECT severity, COUNT(*) AS n FROM findings
             WHERE state IN (${marks}) ${appId ? 'AND app_id = ?' : ''} GROUP BY severity`,
        )
        .all(...ACTIVE_STATES, ...(appId ? [appId] : []))
    for (const row of rows) counts[row.severity] = row.n
    return counts
}

function disabledOf(settings: Effective): Disabled {
    return {
        watchers: WATCHERS.filter((w) => !settings.watcherOn[w]),
        detectors: [...settings.detectorOff].toSorted(),
    }
}

async function appConfig(
    env: QueryEnv,
    app: App,
): Promise<{
    tier: App['tier']
    policy: Policy
    modeChosen: boolean
    configError: string | null
    disabled: Disabled
}> {
    try {
        const { tier, policy, modeChosen } = await resolvePolicy(
            env.ctx,
            app,
            env.configDir,
        )
        const global = await loadGlobalSettings(env.ctx, env.configDir)
        const settings = await loadAppSettings(env.ctx, app, global)
        return {
            tier,
            policy,
            modeChosen,
            configError: null,
            disabled: disabledOf(settings),
        }
    } catch (error) {
        if (!(error instanceof ConfigError)) throw error
        return {
            tier: app.tier,
            policy: { ...DEFAULT_POLICY, ...app.policy },
            modeChosen: app.policy.mode !== undefined,
            configError: error.message,
            disabled: { watchers: [], detectors: [] },
        }
    }
}

async function prodWatched(env: QueryEnv, app: App): Promise<boolean> {
    try {
        return (await loadProdConfig(env.ctx, app, env.configDir)) !== null
    } catch (error) {
        if (error instanceof ConfigError) return false
        throw error
    }
}

export async function appSummary(env: QueryEnv, app: App): Promise<AppSummary> {
    const { tier, policy, modeChosen, configError, disabled } = await appConfig(
        env,
        app,
    )
    const last = env.db
        .query<{ at: string | null }, [string]>(
            'SELECT MAX(finished_at) AS at FROM runs WHERE app_id = ? AND ok = 1',
        )
        .get(app.id)
    const added = env.db
        .query<{ detail: string }, [string]>(
            `SELECT detail FROM events WHERE app_id = ? AND action = 'app_added' ORDER BY id LIMIT 1`,
        )
        .get(app.id)
    const guess = (
        JSON.parse(added?.detail ?? 'null') as {
            tierGuess?: { tier: string; reasons: string[] }
        } | null
    )?.tierGuess
    const tierReasons =
        guess && guess.tier === tier ? guess.reasons
        : tier === app.tier ? []
        : ['set in .maintain.toml']
    return {
        id: app.id,
        name: app.name,
        path: app.path,
        remote: app.remote,
        defaultBranch: app.defaultBranch,
        stacks: app.stacks,
        tier,
        tierReasons,
        mode: modeChosen ? policy.mode : null,
        paused: app.paused,
        addedAt: app.addedAt,
        openFindings: countsFor(env.db, app.id),
        lastScan: last?.at ?? null,
        configError,
        disabled,
        prodWatched: await prodWatched(env, app),
    }
}

export async function listAppSummaries(env: QueryEnv): Promise<AppSummary[]> {
    return Promise.all(listApps(env.db).map((app) => appSummary(env, app)))
}

export async function getAppDetail(
    env: QueryEnv,
    idOrPath: string,
): Promise<AppDetail> {
    const app = requireApp(env.db, idOrPath)
    const { policy } = await appConfig(env, app)
    const summary = await appSummary(env, app)
    return {
        ...summary,
        policy,
        watchers: watcherStatuses(env, summary),
        forecast: forecastFor(env, summary, policy),
    }
}

export async function getStatus(env: QueryEnv): Promise<StatusResponse> {
    const global = await loadGlobalSettings(env.ctx, env.configDir)
    return {
        disabled: disabledOf(effective(global)),
        version: env.version,
        paused: isGloballyPaused(env.db),
        apps: await listAppSummaries(env),
        openFindings: countsFor(env.db),
    }
}

export function toSummary(finding: Finding): FindingSummary {
    return finding
}

export function listFindings(
    db: Db,
    filters: FindingFilters,
    limit = 1000,
): FindingSummary[] {
    const where: string[] = []
    const params: string[] = []
    if (filters.app) {
        where.push('lower(app_id) = lower(?)')
        params.push(filters.app)
    }
    const state = filters.state ?? 'active'
    if (state === 'active') {
        where.push(`state IN (${ACTIVE_STATES.map(() => '?').join(', ')})`)
        params.push(...ACTIVE_STATES)
    } else if (state !== 'all') {
        if (!STATES.includes(state))
            throw new UsageError(`unknown state "${state}"`)
        where.push('state = ?')
        params.push(state)
    }
    if (filters.watcher) {
        if (!WATCHERS.includes(filters.watcher))
            throw new UsageError(`unknown watcher "${filters.watcher}"`)
        where.push('watcher = ?')
        params.push(filters.watcher)
    }
    if (filters.severity) {
        if (!SEVERITIES.includes(filters.severity))
            throw new UsageError(`unknown severity "${filters.severity}"`)
        where.push('severity = ?')
        params.push(filters.severity)
    }
    const ids = db
        .query<{ id: string }, string[]>(
            `SELECT id FROM findings ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
             ORDER BY CASE severity WHEN 'critical' THEN 0 WHEN 'high' THEN 1 WHEN 'medium' THEN 2 WHEN 'low' THEN 3 ELSE 4 END,
                first_seen, id LIMIT ${Math.floor(limit)}`,
        )
        .all(...params)
    return ids.map(({ id }) => getFinding(db, id) as Finding).map(toSummary)
}

type EventRow = Omit<EventRecord, 'detail'> & { detail: string }

export type EventFilters = {
    app?: string
    finding?: string
    actor?: string
    before?: number
    limit?: number
}

export function listEvents(db: Db, filters: EventFilters = {}): EventRecord[] {
    return listEventsPage(db, filters).events
}

export function listEventsPage(
    db: Db,
    filters: EventFilters = {},
): { events: EventRecord[]; next: number | null } {
    const limit = filters.limit ?? 200
    if (!Number.isInteger(limit) || limit < 1)
        throw new UsageError('limit must be a whole number, 1 or more')
    const where: string[] = []
    const params: (string | number)[] = []
    if (filters.app) {
        where.push('lower(e.app_id) = lower(?)')
        params.push(filters.app)
    }
    if (filters.finding) {
        where.push('e.finding_id = ?')
        params.push(filters.finding)
    }
    if (filters.actor) {
        if (!ACTORS.includes(filters.actor as Actor))
            throw new UsageError(`unknown actor "${filters.actor}"`)
        where.push('e.actor = ?')
        params.push(filters.actor)
    }
    if (filters.before !== undefined) {
        if (!Number.isInteger(filters.before))
            throw new UsageError('before must be an event id')
        where.push('e.id < ?')
        params.push(filters.before)
    }
    const rows = db
        .query<EventRow, (string | number)[]>(
            `SELECT e.id, e.ts, e.app_id AS appId, e.finding_id AS findingId, e.actor, e.action, e.detail,
                    f.title AS findingTitle
             FROM events e LEFT JOIN findings f ON f.id = e.finding_id
             ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
             ORDER BY e.id DESC LIMIT ${limit + 1}`,
        )
        .all(...params)
    const page = rows.slice(0, limit)
    return {
        events: page.map((row) => ({
            ...row,
            detail: JSON.parse(row.detail) as Json,
        })),
        next: rows.length > limit ? (page.at(-1)?.id ?? null) : null,
    }
}

export function getFindingDetail(db: Db, id: string): FindingDetail {
    const finding = getFinding(db, id)
    if (!finding) throw new UserError(`no finding ${id}`)
    return {
        ...toSummary(finding),
        events: listEvents(db, { finding: id, limit: 500 }).toReversed(),
        attemptLog: listAttempts(db, id),
    }
}

function forecastFor(env: QueryEnv, app: AppSummary, policy: Policy): Forecast {
    const rows = env.db
        .query<{ id: string }, [string]>(
            `SELECT id FROM findings WHERE app_id = ? AND state IN ('open', 'proposed') AND hold = 0`,
        )
        .all(app.id)
    const out: Forecast = {
        mode: app.mode,
        mergeAlone: 0,
        waitForYou: 0,
        onlyReported: 0,
    }
    for (const { id } of rows) {
        const finding = getFinding(env.db, id) as Finding
        const fixable =
            finding.state === 'proposed'
            || (['deterministic', 'agent'].includes(finding.fix)
                && finding.watcher !== 'review')
        if (!fixable) continue
        if (app.mode === null || app.mode === 'report') out.onlyReported++
        else if (
            app.mode === 'auto'
            && finding.state === 'open'
            && (finding.fix === 'deterministic' || policy.agentAutoMerge)
            && matchesAutoMerge(policy.autoMerge, finding)
        )
            out.mergeAlone++
        else out.waitForYou++
    }
    return out
}

function watcherStatuses(env: QueryEnv, app: AppSummary): WatcherStatus[] {
    const now = env.ctx.now()
    const appId = app.id
    return WATCHERS.filter(
        (watcher) => !app.disabled.watchers.includes(watcher),
    )
        .filter((watcher) => watcher !== 'prod' || app.prodWatched)
        .filter((watcher) => watcher !== 'review' || app.tier !== 'archived')
        .map((watcher) => {
            const last = env.db
                .query<{ at: string | null }, [string, string]>(
                    'SELECT MAX(finished_at) AS at FROM runs WHERE app_id = ? AND watcher = ? AND ok = 1',
                )
                .get(appId, watcher)
            const latest = env.db
                .query<
                    { ok: number | null; error: string | null },
                    [string, string]
                >(
                    'SELECT ok, error FROM runs WHERE app_id = ? AND watcher = ? AND finished_at IS NOT NULL ORDER BY id DESC LIMIT 1',
                )
                .get(appId, watcher)
            return {
                watcher,
                lastRun: last?.at ?? null,
                nextRun:
                    DETECTORS.some((d) => d.watcher === watcher) ?
                        nextRun(watcher, last?.at ?? null, now)
                    :   null,
                lastError: latest && latest.ok === 0 ? latest.error : null,
            }
        })
}

function idsOf(db: Db, sql: string, ...params: string[]): string[] {
    return db
        .query<{ id: string }, string[]>(sql)
        .all(...params)
        .map((row) => row.id)
}

const SEVERITY_ORDER = `CASE severity WHEN 'critical' THEN 0 WHEN 'high' THEN 1 WHEN 'medium' THEN 2 WHEN 'low' THEN 3 ELSE 4 END`

function inboxItem(db: Db, id: string, doneAt: string | null): InboxItem {
    const finding = toSummary(getFinding(db, id) as Finding)
    const attempts = listAttempts(db, id)
    const last = attempts.at(-1)
    const proofs: Proof[] = last?.proofs ?? []
    const costUsd =
        attempts.some((a) => a.costUsd !== null) ?
            attempts.reduce((sum, a) => sum + (a.costUsd ?? 0), 0)
        :   null
    return {
        ...finding,
        idea: finding.fix === 'feature',
        proofs,
        files: last?.diff?.files.length ?? 0,
        costUsd,
        doneAt,
    }
}

type Plain = Record<string, Json>

function packagesOf(finding: Finding): Plain[] {
    const packages = (finding.evidence as Plain | null)?.packages
    return Array.isArray(packages) ? (packages as Plain[]) : []
}

const worstOf = (severities: Severity[]): Severity =>
    severities.toSorted(
        (a, b) => SEVERITIES.indexOf(a) - SEVERITIES.indexOf(b),
    )[0] as Severity

function attentionRows(
    findings: Finding[],
    apps: Map<string, { tier: AppSummary['tier']; automatic: boolean }>,
): AttentionRow[] {
    const groups = new Map<string, Finding[]>()
    for (const finding of findings) {
        const key = `${finding.appId}|${finding.detector}|${finding.kind === 'vuln-major' ? 'vuln' : finding.kind}`
        groups.set(key, [...(groups.get(key) ?? []), finding])
    }
    const rows = [...groups].map(([key, members]): AttentionRow => {
        const first = members[0] as Finding
        const app = apps.get(first.appId)
        const packages = new Map<string, Plain>()
        for (const member of members)
            for (const row of packagesOf(member))
                if (row.notice !== true)
                    packages.set(`${row.name}@${row.installed}`, row)
        const production = [...packages.values()].filter(
            (row) => row.scope !== 'development',
        ).length
        const title =
            packages.size > 0 ?
                `${packages.size} vulnerable ${packages.size === 1 ? 'package' : 'packages'}, ${production === 0 ? 'none used in production' : `${production} used in production`}`
            : members.length > 1 ?
                `${first.title} (and ${members.length - 1} more like it)`
            :   first.title
        return {
            key,
            appId: first.appId,
            tier: app?.tier ?? 'side',
            severity: worstOf(members.map((m) => m.severity)),
            title,
            findingIds: members.map((m) => m.id),
            fixable: members.some(
                (m) =>
                    ['deterministic', 'agent'].includes(m.fix)
                    && m.state === 'open',
            ),
            intent: members.find((m) => m.intent)?.intent ?? null,
            production,
        }
    })
    const heads = new Map(
        [...groups].map(([key, members]) => [
            key,
            members.toSorted(
                (a, b) =>
                    SEVERITIES.indexOf(a.severity)
                    - SEVERITIES.indexOf(b.severity),
            )[0] as Finding,
        ]),
    )
    const ranked = (row: AttentionRow) => ({
        finding: heads.get(row.key) as Finding,
        tier: row.tier,
    })
    return rows.toSorted(
        (a, b) =>
            compareRanked(ranked(a), ranked(b)) || a.key.localeCompare(b.key),
    )
}

export async function getInbox(env: QueryEnv): Promise<InboxResponse> {
    const { db, ctx } = env
    const now = ctx.now()
    const proposed = idsOf(
        db,
        `SELECT id FROM findings WHERE state = 'proposed' ORDER BY ${SEVERITY_ORDER}, first_seen, id`,
    ).map((id) => inboxItem(db, id, null))
    const needsYou = idsOf(
        db,
        `SELECT id FROM findings
         WHERE state = 'needs_you'
            OR (state = 'open' AND fix IN ('manual', 'none') AND severity IN ('critical', 'high', 'medium'))
            OR (state = 'open' AND (watcher = 'review' OR (watcher = 'jobs' AND kind = 'agent')))
         ORDER BY ${SEVERITY_ORDER}, first_seen, id`,
    ).map((id) => inboxItem(db, id, null))

    const apps = listApps(db)
    const settings = new Map<
        string,
        { tier: AppSummary['tier']; automatic: boolean }
    >()
    for (const app of apps) {
        const { tier, policy, modeChosen } = await appConfig(env, app)
        settings.set(app.id, {
            tier,
            automatic: modeChosen && policy.mode !== 'report',
        })
    }
    const serious = idsOf(
        db,
        `SELECT id FROM findings
         WHERE state IN ('open', 'gave_up') AND severity IN ('critical', 'high') AND watcher != 'review'
         ORDER BY ${SEVERITY_ORDER}, first_seen, id`,
    )
        .map((id) => getFinding(db, id) as Finding)
        .filter(
            (finding) =>
                !(
                    settings.get(finding.appId)?.automatic
                    && ['deterministic', 'agent'].includes(finding.fix)
                    && finding.state === 'open'
                    && !finding.hold
                ) && !needsYou.some((item) => item.id === finding.id),
        )
    const attention = attentionRows(serious, settings)

    const since = new Date(now.getTime() - 7 * 24 * 3600_000).toISOString()
    const mergedRows = db
        .query<{ id: string; at: string }, [string]>(
            `SELECT id, merged_at AS at FROM findings
             WHERE state = 'merged' AND merged_alone = 1 AND merged_at >= ?
             ORDER BY merged_at DESC, id LIMIT 50`,
        )
        .all(since)
    const done = mergedRows.map((row) => inboxItem(db, row.id, row.at))

    const shown = new Set([
        ...proposed.map((item) => item.id),
        ...needsYou.map((item) => item.id),
        ...serious.map((finding) => finding.id),
    ])
    const openRows = db
        .query<{ id: string; app_id: string }, []>(
            `SELECT id, app_id FROM findings WHERE state IN (${ACTIVE_STATES.map((s) => `'${s}'`).join(', ')})`,
        )
        .all()
    const activeApps = new Set(openRows.map((row) => row.app_id))
    const rest = openRows.filter((row) => !shown.has(row.id))
    const lastScan =
        db
            .query<{ at: string | null }, []>(
                'SELECT MAX(finished_at) AS at FROM runs WHERE ok = 1',
            )
            .get()?.at ?? null
    const lastRuns = db
        .query<{ app_id: string; watcher: Watcher; at: string }, []>(
            `SELECT r.app_id, r.watcher, MAX(r.finished_at) AS at FROM runs r
             JOIN apps a ON a.id = r.app_id
             WHERE r.ok = 1 AND a.paused = 0 GROUP BY r.app_id, r.watcher`,
        )
        .all()
    const nexts = lastRuns
        .map((row) => nextRun(row.watcher, row.at, now))
        .filter((value): value is string => value !== null)
        .toSorted()
    const day = now.toISOString().slice(0, 10)
    const spend =
        db
            .query<{ total: number | null }, [string]>(
                'SELECT SUM(cost_usd) AS total FROM attempts WHERE substr(started_at, 1, 10) = ?',
            )
            .get(day)?.total ?? 0
    return {
        count: proposed.length + needsYou.length + attention.length,
        proposed,
        needsYou,
        attention,
        done,
        apps: {
            total: apps.length,
            quiet: apps.filter((app) => !activeApps.has(app.id)).length,
        },
        rest: {
            findings: rest.length,
            apps: new Set(rest.map((row) => row.app_id)).size,
        },
        daemon: daemonState(env),
        footer: {
            lastScan,
            nextScan: nexts[0] ?? null,
            spendToday: Math.round(spend * 100) / 100,
            paused: isGloballyPaused(db),
        },
    }
}
