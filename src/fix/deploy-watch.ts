import { patchChange, recordState } from '../core/changes.ts'
import { ConfigError } from '../core/errors.ts'
import { recordEvent } from '../core/events.ts'
import { transition } from '../core/finding.ts'
import { loadProdConfig } from '../core/prod-config.ts'
import { type App, listApps } from '../core/registry.ts'
import { inputFor } from '../detectors/prod/common.ts'
import { productionHealthySince } from '../detectors/prod/health.ts'
import { PROD_CHECKS } from '../detectors/prod/index.ts'
import {
    type DeployRecord,
    readDeploys,
    writeDeploys,
} from '../detectors/prod/deploys.ts'
import { workDir } from './clone.ts'
import type { FixEnv } from './env.ts'
import { git } from './git.ts'

const FULL_CHECKS = new Set(['prod/assets', 'prod/exposed', 'prod/tls'])
const UNHEALTHY_AFTER_TICKS = 3

export type DeployResult = {
    findingId: string
    outcome: 'waiting' | 'verified' | 'unhealthy' | 'late' | 'skipped'
    detail: string
}

type MergedRow = {
    id: string
    appId: string
    title: string
    sha: string
    mergedAt: string
}

async function expectedVersion(
    env: FixEnv,
    app: App,
    sha: string,
): Promise<string | null> {
    const dir = workDir(env, app)
    const show = async (ref: string): Promise<string | null> => {
        const result = await git(env, dir, ['show', `${ref}:package.json`])
        if (result.code !== 0) return null
        try {
            const version = (JSON.parse(result.stdout) as { version?: unknown })
                .version
            return typeof version === 'string' ? version : null
        } catch {
            return null
        }
    }
    const after = await show(sha)
    const before = await show(`${sha}^`)
    return after && after !== before ? after : null
}

async function isDescendant(
    env: FixEnv,
    app: App,
    sha: string,
    deployed: string,
): Promise<boolean> {
    if (!/^[0-9a-f]{7,40}$/i.test(deployed)) return false
    try {
        const result = await git(env, workDir(env, app), [
            'merge-base',
            '--is-ancestor',
            sha,
            deployed,
        ])
        return result.code === 0
    } catch {
        return false
    }
}

export async function watchDeploys(
    env: FixEnv,
    only?: string,
): Promise<DeployResult[]> {
    const results: DeployResult[] = []
    const apps = listApps(env.db)
    const rows = env.db
        .query<MergedRow, []>(
            `SELECT id, app_id AS appId, title, merged_sha AS sha, merged_at AS mergedAt
             FROM findings WHERE state = 'merged' AND merged_sha IS NOT NULL AND merged_at IS NOT NULL
             ORDER BY merged_at`,
        )
        .all()
    const ctx = { ...env.ctx, configDir: env.configDir }
    for (const row of rows) {
        if (only && row.appId !== only) continue
        const app = apps.find((a) => a.id === row.appId)
        if (!app || app.paused) continue
        let config
        try {
            config = await loadProdConfig(ctx, app, env.configDir)
        } catch (error) {
            if (error instanceof ConfigError) continue
            throw error
        }
        if (!config?.version) continue
        const waitMs = config.deployWaitMinutes * 60_000
        const now = ctx.now()
        const age = now.getTime() - Date.parse(row.mergedAt)
        const records = await readDeploys(ctx, app.id)
        let record: DeployRecord | undefined = Object.values(records).find(
            ({ sha }) => sha === row.sha,
        )
        if (!record) {
            if (age > waitMs) continue
            const expect =
                config.version.compare === 'package' ?
                    await expectedVersion(env, app, row.sha)
                :   row.sha
            record = {
                title: row.title,
                sha: row.sha,
                mergedAt: row.mergedAt,
                expect,
                status: expect ? 'waiting' : 'skipped',
                failures: 0,
                problems: [],
            }
            records[row.id] = record
            await writeDeploys(ctx, app.id, records)
        }
        if (record.status !== 'waiting') continue
        const health = await productionHealthySince(ctx, app, {
            since: new Date(row.mergedAt),
            mergedSha: row.sha,
            expectVersion: record.expect ?? undefined,
            isNewer: (deployed) => isDescendant(env, app, row.sha, deployed),
        })
        const finish = async (
            status: DeployRecord['status'],
            problems: string[],
        ): Promise<void> => {
            record.status = status
            record.problems = problems
            await writeDeploys(ctx, app.id, records)
        }
        if (!health.shows) {
            if (age > waitMs) {
                await finish('late', [])
                results.push({
                    findingId: row.id,
                    outcome: 'late',
                    detail: `production did not show the merge within ${config.deployWaitMinutes} minutes`,
                })
            } else
                results.push({
                    findingId: row.id,
                    outcome: 'waiting',
                    detail: 'production does not show the merged version yet',
                })
            continue
        }
        const problems = [...health.problems]
        if (problems.length === 0) {
            const input = await inputFor(app, ctx)
            if (input)
                for (const check of PROD_CHECKS.filter((c) =>
                    FULL_CHECKS.has(c.id),
                ))
                    for (const found of await check.run(input))
                        problems.push(found.title)
        }
        const shown = health.deployed ?? record.expect ?? row.sha
        const version =
            config.version.compare === 'sha' ? shown.slice(0, 7) : shown
        if (problems.length === 0) {
            await finish('verified', [])
            recordEvent(env.db, {
                ts: now.toISOString(),
                appId: app.id,
                findingId: row.id,
                actor: 'runner',
                action: 'deploy_verified',
                detail: {
                    version,
                    text: `deploy of ${app.id} verified: ${version} is live and healthy`,
                },
            })
            results.push({
                findingId: row.id,
                outcome: 'verified',
                detail: `deploy of ${app.id} verified: ${version} is live and healthy`,
            })
            continue
        }
        record.failures++
        if (record.failures < UNHEALTHY_AFTER_TICKS && age <= waitMs) {
            record.problems = problems
            await writeDeploys(ctx, app.id, records)
            results.push({
                findingId: row.id,
                outcome: 'waiting',
                detail: `production shows ${version} but ${problems.join('; ')}`,
            })
            continue
        }
        await finish('unhealthy', problems)
        const command = `maintain undo ${row.id}`
        const reason = `After this merge ${app.id} shows ${version} but is not healthy: ${problems.join('; ')}. To undo the merge: ${command}`
        transition(env.db, row.id, 'needs_you', {
            actor: 'runner',
            now,
            action: 'needs_you',
            detail: { reason, command, problems },
            patch: { hold: true, watch: 'none' },
        })
        patchChange(env.db, row.id, {
            failure: 'It is online, but your app does not work properly since.',
            failureNext: 'Undo it to go back to how it was before.',
        })
        recordState(env.db, row.id, now)
        results.push({
            findingId: row.id,
            outcome: 'unhealthy',
            detail: reason,
        })
    }
    return results
}
