import { patchChange, recordState } from '../core/changes.ts'
import {
    type Finding,
    getFinding,
    patchFinding,
    transition,
} from '../core/finding.ts'
import { type App, listApps } from '../core/registry.ts'
import { note } from './attempt.ts'
import { followDeliveries } from './deliver.ts'
import { pictureApps } from './pictures.ts'
import { lookAtChecks } from './checks.ts'
import { checkStarts } from './starts.ts'
import { syncClone, targetApp } from './clone.ts'
import { isPaused } from './eligibility.ts'
import type { FixEnv } from './env.ts'
import { git } from './git.ts'
import { revertMerged } from './intents.ts'
import { watchDeploys } from './deploy-watch.ts'
import { acquireLock } from './lock.ts'
import { gh } from './publish.ts'

const WATCH_MS = 24 * 60 * 60 * 1000

type Run = {
    headSha: string
    status: string
    conclusion: string
    url: string
    workflowName: string
}

export type WatchResult = {
    findingId: string
    outcome:
        | 'green'
        | 'red-reverted'
        | 'red-kept'
        | 'waiting'
        | 'expired'
        | 'blocked'
        | 'deploy-waiting'
        | 'deploy-verified'
        | 'deploy-unhealthy'
        | 'deploy-late'
    detail: string
}

async function runsFor(env: FixEnv, app: App): Promise<Run[] | null> {
    const result = await gh(env, [
        'run',
        'list',
        '--repo',
        app.remote as string,
        '--branch',
        app.defaultBranch,
        '--limit',
        '30',
        '--json',
        'headSha,status,conclusion,url,workflowName',
    ])
    if (result.code !== 0) return null
    try {
        return JSON.parse(result.stdout) as Run[]
    } catch {
        return null
    }
}

function mergedShas(env: FixEnv): Set<string> {
    return new Set(
        env.db
            .query<{ sha: string }, []>(
                'SELECT merged_sha AS sha FROM findings WHERE merged_sha IS NOT NULL',
            )
            .all()
            .map((r) => r.sha),
    )
}

async function watchOne(
    env: FixEnv,
    finding: Finding,
    app: App,
): Promise<WatchResult | null> {
    const sha = finding.mergedSha as string
    const laterThan = async (recent: boolean): Promise<string[]> => {
        const { dir, baseRef } = await syncClone(env, app, undefined, {
            recent,
        })
        const listed = await git(env, dir, [
            'rev-list',
            '--reverse',
            `${sha}..${baseRef}`,
        ])
        return listed.stdout.split('\n').filter(Boolean)
    }
    const later = await laterThan(true)
    const runs = await runsFor(env, app)
    if (!runs) return null
    const family = new Set([sha, ...later])
    const completed = runs.filter(
        (r) => family.has(r.headSha) && r.status === 'completed',
    )
    const since = env.ctx.now().getTime() - Date.parse(finding.mergedAt ?? '')
    if (completed.length === 0) {
        if (since > WATCH_MS) {
            patchFinding(
                env.db,
                finding.id,
                { watch: 'none' },
                {
                    actor: 'runner',
                    now: env.ctx.now(),
                    action: 'watch_expired',
                },
            )
            return {
                findingId: finding.id,
                outcome: 'expired',
                detail: 'no CI run completed within 24 hours',
            }
        }
        return {
            findingId: finding.id,
            outcome: 'waiting',
            detail: 'no completed run yet',
        }
    }
    const failed = completed.filter(
        (r) => r.conclusion === 'failure' || r.conclusion === 'timed_out',
    )
    if (failed.length === 0) {
        patchFinding(
            env.db,
            finding.id,
            { watch: 'green' },
            {
                actor: 'runner',
                now: env.ctx.now(),
                action: 'watch_green',
                detail: { runs: completed.map((r) => r.url) },
            },
        )
        return {
            findingId: finding.id,
            outcome: 'green',
            detail: 'the default branch CI is green after the merge',
        }
    }
    const known = mergedShas(env)
    // About to take it back: what someone sent this very minute counts.
    const human = (await laterThan(false)).filter((c) => !known.has(c))
    const links = failed.map((r) => r.url)
    if (human.length > 0 || since > WATCH_MS) {
        patchFinding(
            env.db,
            finding.id,
            { watch: 'red' },
            {
                actor: 'runner',
                now: env.ctx.now(),
                action: 'watch_red_kept',
                detail: {
                    runs: links,
                    humanCommits: human.length,
                    hours: Math.round(since / 3_600_000),
                },
            },
        )
        return {
            findingId: finding.id,
            outcome: 'red-kept',
            detail: 'CI is red, but other commits followed or 24 hours passed: not reverted',
        }
    }
    if (isPaused(env.db, app.id))
        return {
            findingId: finding.id,
            outcome: 'blocked',
            detail: 'paused: not reverting now',
        }
    const reason = `The default branch CI went red after this merge: ${links.join(' ')}`
    const reverted = await revertMerged(env, finding, app, reason)
    if (!reverted.ok) {
        note(env, finding, 'watch_revert_failed', {
            reason: reverted.reason,
            runs: links,
        })
        return {
            findingId: finding.id,
            outcome: 'blocked',
            detail: reverted.reason,
        }
    }
    const now = env.ctx.now()
    transition(env.db, finding.id, 'reverted', {
        actor: 'runner',
        now,
        action: 'reverted_by_watch',
        detail: {
            runs: links,
            revertSha: reverted.sha,
            revertUrl: reverted.url,
            reason,
        },
        patch: { watch: 'red' },
    })
    transition(env.db, finding.id, 'needs_you', {
        actor: 'runner',
        now,
        action: 'needs_you',
        detail: {
            reason: 'reverted after a red CI run; not retried alone',
            runs: links,
            revert: reverted.url,
        },
        patch: { hold: true },
    })
    patchChange(env.db, finding.id, {
        undoneAt: now.toISOString(),
        failure: 'It broke the checks after going online, so it was undone.',
        failureNext: 'Ask it to try again, or say no to it.',
    })
    recordState(env.db, finding.id, now)
    return {
        findingId: finding.id,
        outcome: 'red-reverted',
        detail: `reverted: ${links.join(' ')}`,
    }
}

export async function watchMerged(
    env: FixEnv,
    only?: string,
): Promise<WatchResult[]> {
    const results: WatchResult[] = []
    const apps = listApps(env.db)
    const rows = env.db
        .query<{ id: string }, []>(
            `SELECT id FROM findings WHERE state = 'merged' AND merged_alone = 1 AND watch = 'open' ORDER BY merged_at`,
        )
        .all()
    for (const row of rows) {
        const current = getFinding(env.db, row.id)
        if (!current?.mergedSha) continue
        if (only && current.appId !== only) continue
        const owner = apps.find((a) => a.id === current.appId)
        if (!owner?.focus || !owner.remote) continue
        const app = targetApp(owner, current)
        const lock = acquireLock(
            `${env.home}/work/${app.id}.lock`,
            env.ctx.now(),
        )
        if (!lock) continue
        try {
            const result = await watchOne(env, current, app)
            if (result) results.push(result)
        } catch (error) {
            results.push({
                findingId: current.id,
                outcome: 'blocked',
                detail: error instanceof Error ? error.message : String(error),
            })
        } finally {
            lock.release()
        }
    }
    const deploys = await watchDeploys(env, only)
    await followDeliveries(env, only)
    await checkStarts(env, only)
    await lookAtChecks(env, only)
    await pictureApps(env, only)
    for (const deploy of deploys)
        if (deploy.outcome !== 'skipped')
            results.push({
                findingId: deploy.findingId,
                outcome: `deploy-${deploy.outcome}`,
                detail: deploy.detail,
            })
    return results
}
