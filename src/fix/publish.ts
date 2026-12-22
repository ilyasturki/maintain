import { isCopy, refreshCopy } from '../core/copies.ts'
import type { ExecResult } from '../core/ctx.ts'
import type { App } from '../core/registry.ts'
import { CI_ENV, type FixEnv } from './env.ts'
import { git, readOwnerOut, readOwner } from './git.ts'

export function gh(
    env: FixEnv,
    cwd: string,
    args: string[],
    timeoutMs = 60_000,
): Promise<ExecResult> {
    return env.ctx.exec('gh', args, { cwd, env: CI_ENV, timeoutMs })
}

export async function hasWorkflow(env: FixEnv, dir: string): Promise<boolean> {
    return (
        (await env.ctx.glob('.github/workflows/*.{yml,yaml}', dir)).length > 0
    )
}

export async function pushBranch(
    env: FixEnv,
    app: App,
    dir: string,
    branch: string,
): Promise<string | null> {
    const remote = app.remote ? 'upstream' : 'origin'
    const result = await git(env, dir, [
        'push',
        '-q',
        '--force',
        remote,
        `${branch}:refs/heads/${branch}`,
    ])
    return result.code === 0 ?
            null
        :   (result.stderr || result.stdout).trim().slice(0, 400)
}

export async function deleteRemoteBranch(
    env: FixEnv,
    app: App,
    dir: string,
    branch: string,
): Promise<void> {
    await git(env, dir, [
        'push',
        '-q',
        app.remote ? 'upstream' : 'origin',
        '--delete',
        branch,
    ])
}

export async function openPullRequest(
    env: FixEnv,
    app: App,
    dir: string,
    branch: string,
    title: string,
    body: string,
): Promise<{ url: string } | { error: string }> {
    const result = await gh(env, dir, [
        'pr',
        'create',
        '--repo',
        app.remote as string,
        '--head',
        branch,
        '--base',
        app.defaultBranch,
        '--title',
        title,
        '--body',
        body,
    ])
    const url = result.stdout.trim().split('\n').pop() ?? ''
    if (result.code === 0 && /^https?:\/\//.test(url)) return { url }
    const error = (result.stderr || result.stdout).trim().slice(0, 400)
    if (!/already exists/.test(error)) return { error }
    const open = await gh(env, dir, [
        'pr',
        'view',
        branch,
        '--repo',
        app.remote as string,
        '--json',
        'url,state',
    ])
    let found: { url?: string; state?: string } | null = null
    try {
        found = JSON.parse(open.stdout) as { url?: string; state?: string }
    } catch {
        found = null
    }
    if (open.code !== 0 || found?.state !== 'OPEN' || !found.url)
        return { error }
    const edited = await gh(env, dir, [
        'pr',
        'edit',
        found.url,
        '--title',
        title,
        '--body',
        body,
    ])
    if (edited.code !== 0)
        return {
            error: (edited.stderr || edited.stdout).trim().slice(0, 400),
        }
    return { url: found.url }
}

export type ChecksState = 'green' | 'red' | 'timeout' | 'none'

type Check = { name?: string; bucket?: string; state?: string }

export type ChecksResult = { state: ChecksState; failing: string[] }

export const checksWords = ({ state, failing }: ChecksResult): string =>
    `the pull request checks are ${state}${failing.length > 0 ? ` (${failing.join(', ')})` : ''}`

export async function pullRequestChecks(
    env: FixEnv,
    dir: string,
    url: string,
    workflow: boolean,
): Promise<ChecksResult> {
    if (!workflow) return { state: 'none', failing: [] }
    const sleep =
        env.sleep
        ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)))
    const deadline =
        env.ctx.now().getTime() + (env.checksDeadlineMs ?? 20 * 60_000)
    for (;;) {
        const result = await gh(env, dir, [
            'pr',
            'checks',
            url,
            '--json',
            'name,bucket,state',
        ])
        let checks: Check[] = []
        try {
            checks = JSON.parse(result.stdout) as Check[]
        } catch {}
        if (checks.length > 0) {
            const failing = checks
                .filter((c) => c.bucket === 'fail' || c.bucket === 'cancel')
                .map((c) => c.name ?? 'unnamed check')
            if (failing.length > 0) return { state: 'red', failing }
            if (
                checks.every(
                    (c) => c.bucket === 'pass' || c.bucket === 'skipping',
                )
            )
                return { state: 'green', failing: [] }
        }
        if (env.ctx.now().getTime() >= deadline)
            return { state: 'timeout', failing: [] }
        await sleep(env.checksPollMs ?? 30_000)
    }
}

export async function mergePullRequest(
    env: FixEnv,
    dir: string,
    url: string,
    matchHead?: string,
): Promise<{ sha: string } | { error: string }> {
    const merged = await gh(
        env,
        dir,
        [
            'pr',
            'merge',
            url,
            '--squash',
            '--delete-branch',
            ...(matchHead ? ['--match-head-commit', matchHead] : []),
        ],
        120_000,
    )
    if (merged.code !== 0)
        return { error: (merged.stderr || merged.stdout).trim().slice(0, 400) }
    const view = await gh(env, dir, [
        'pr',
        'view',
        url,
        '--json',
        'mergeCommit,state',
    ])
    try {
        const parsed = JSON.parse(view.stdout) as {
            mergeCommit?: { oid?: string } | null
        }
        const sha = parsed.mergeCommit?.oid
        if (sha) return { sha }
    } catch {}
    return { error: 'merged, but the merge commit could not be read' }
}

export async function checkedOutAt(
    env: FixEnv,
    appPath: string,
    branch: string,
): Promise<string | null> {
    const listing = await readOwnerOut(env, appPath, [
        'worktree',
        'list',
        '--porcelain',
    ])
    if (listing === null) return appPath
    for (const block of listing.split('\n\n')) {
        const lines = block.split('\n')
        const path = lines.find((l) => l.startsWith('worktree '))?.slice(9)
        if (path && lines.includes(`branch refs/heads/${branch}`)) return path
    }
    return null
}

export type ForwardResult =
    { ok: true; sha: string } | { ok: false; reason: string; command: string }

export async function fastForwardDefault(
    env: FixEnv,
    app: App,
    dir: string,
    branch: string,
): Promise<ForwardResult> {
    const sha = (await git(env, dir, ['rev-parse', branch])).stdout.trim()
    if (isCopy(env.home, app.path))
        return await deliverFromCopy(env, app, branch, sha)
    const checkout = await checkedOutAt(env, app.path, app.defaultBranch)
    if (checkout === null) {
        const pushed = await git(env, dir, [
            'push',
            '-q',
            'origin',
            `${branch}:refs/heads/${app.defaultBranch}`,
        ])
        if (pushed.code === 0) return { ok: true, sha }
        return {
            ok: false,
            reason: `${app.defaultBranch} moved or refused the push: ${pushed.stderr.trim().slice(0, 200)}`,
            command: `git -C ${app.path} merge --ff-only ${branch}`,
        }
    }
    const command = `git -C ${checkout} merge --ff-only ${branch}`
    const status = await readOwner(env, checkout, ['status', '--porcelain'])
    if (status.code !== 0 || status.stdout.trim() !== '')
        return {
            ok: false,
            reason: `the checkout at ${checkout} has local changes`,
            command,
        }
    const merged = await git(env, checkout, ['merge', '--ff-only', branch])
    if (merged.code !== 0)
        return {
            ok: false,
            reason: `not a fast-forward: ${merged.stderr.trim().slice(0, 200)}`,
            command,
        }
    return { ok: true, sha }
}

// The copy is the tool's own, so it moves at once and the change goes on to the address.
async function deliverFromCopy(
    env: FixEnv,
    app: App,
    branch: string,
    sha: string,
): Promise<ForwardResult> {
    const command = `git -C ${app.path} push origin ${app.defaultBranch}`
    await refreshCopy(env.ctx, app)
    const merged = await git(env, app.path, [
        'merge',
        '-q',
        '--ff-only',
        branch,
    ])
    if (merged.code !== 0)
        return {
            ok: false,
            reason: `${app.defaultBranch} moved since the change was made`,
            command,
        }
    const pushed = await git(env, app.path, [
        'push',
        '-q',
        'origin',
        app.defaultBranch,
    ])
    if (pushed.code === 0) return { ok: true, sha }
    await git(env, app.path, [
        'reset',
        '--hard',
        '-q',
        `origin/${app.defaultBranch}`,
    ])
    return {
        ok: false,
        reason: `the address refused the change: ${pushed.stderr.trim().slice(0, 200)}`,
        command,
    }
}

export async function defaultBranchCiRed(
    env: FixEnv,
    app: App,
    dir: string,
): Promise<{ red: boolean; known: boolean; detail: string }> {
    const result = await gh(env, dir, [
        'run',
        'list',
        '--repo',
        app.remote as string,
        '--branch',
        app.defaultBranch,
        '--limit',
        '5',
        '--json',
        'conclusion,status,workflowName',
    ])
    if (result.code !== 0)
        return {
            red: false,
            known: false,
            detail: 'gh could not read the default branch runs',
        }
    try {
        const runs = (
            JSON.parse(result.stdout) as {
                conclusion: string
                status: string
                workflowName: string
            }[]
        ).filter((r) => r.status === 'completed')
        const failed = runs.filter((r) => r.conclusion === 'failure')
        return {
            red: failed.length > 0 && runs[0]?.conclusion === 'failure',
            known: true,
            detail:
                failed.length ?
                    `${failed[0]?.workflowName} is red`
                :   'default branch CI is green',
        }
    } catch {
        return { red: false, known: false, detail: 'unreadable gh output' }
    }
}
