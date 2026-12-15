import { listAttempts } from '../core/attempts.ts'
import type { Ctx } from '../core/ctx.ts'
import type { Db } from '../core/db.ts'
import { UsageError, UserError } from '../core/errors.ts'
import { type Finding, getFinding } from '../core/finding.ts'
import { isGloballyPaused } from '../core/meta.ts'
import { ConfigError } from '../core/errors.ts'
import { DEFAULT_POLICY, resolvePolicy } from '../core/policy.ts'
import { type Effective, effective, loadAppSettings } from '../core/settings.ts'
import { loadGlobalSettings } from '../daemon/global.ts'
import { type App, listApps, requireApp } from '../core/registry.ts'
import {
    ACTIVE_STATES,
    SEVERITIES,
    STATES,
    WATCHERS,
    type Json,
    type Policy,
} from '../core/types.ts'
import type {
    AppDetail,
    Disabled,
    AppSummary,
    EventRecord,
    FindingDetail,
    FindingFilters,
    FindingSummary,
    SeverityCounts,
    StatusResponse,
} from './types.ts'

export type QueryEnv = {
    db: Db
    ctx: Ctx
    configDir: string
    version: string
    home: string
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
    configError: string | null
    disabled: Disabled
}> {
    try {
        const { tier, policy } = await resolvePolicy(
            env.ctx,
            app,
            env.configDir,
        )
        const global = await loadGlobalSettings(env.ctx, env.configDir)
        const settings = await loadAppSettings(env.ctx, app, global)
        return {
            tier,
            policy,
            configError: null,
            disabled: disabledOf(settings),
        }
    } catch (error) {
        if (!(error instanceof ConfigError)) throw error
        return {
            tier: app.tier,
            policy: { ...DEFAULT_POLICY, ...app.policy },
            configError: error.message,
            disabled: { watchers: [], detectors: [] },
        }
    }
}

export async function appSummary(env: QueryEnv, app: App): Promise<AppSummary> {
    const { tier, configError, disabled } = await appConfig(env, app)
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
        paused: app.paused,
        addedAt: app.addedAt,
        openFindings: countsFor(env.db, app.id),
        lastScan: last?.at ?? null,
        configError,
        disabled,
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
    return { ...(await appSummary(env, app)), policy }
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
        where.push('app_id = ?')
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

export function listEvents(
    db: Db,
    filters: { app?: string; finding?: string; limit?: number } = {},
): EventRecord[] {
    const limit = filters.limit ?? 200
    if (!Number.isInteger(limit) || limit < 1)
        throw new UsageError('limit must be a whole number, 1 or more')
    const where: string[] = []
    const params: string[] = []
    if (filters.app) {
        where.push('app_id = ?')
        params.push(filters.app)
    }
    if (filters.finding) {
        where.push('finding_id = ?')
        params.push(filters.finding)
    }
    return db
        .query<EventRow, string[]>(
            `SELECT id, ts, app_id AS appId, finding_id AS findingId, actor, action, detail
             FROM events ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
             ORDER BY id DESC LIMIT ${limit}`,
        )
        .all(...params)
        .map((row) => ({ ...row, detail: JSON.parse(row.detail) as Json }))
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
