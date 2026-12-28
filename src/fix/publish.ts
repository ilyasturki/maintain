import type { ExecResult } from '../core/ctx.ts'
import type { App } from '../core/registry.ts'
import { CI_ENV, type FixEnv } from './env.ts'
import { addressFor, push } from './clone.ts'
import { OWN_EMAIL, git, readOwnerOut } from './git.ts'

// Never where an app was laid out: gh runs git there.
export function gh(
    env: FixEnv,
    args: string[],
    timeoutMs = 60_000,
): Promise<ExecResult> {
    return env.ctx.exec('gh', args, { cwd: env.home, env: CI_ENV, timeoutMs })
}

// The pull request flow is for GitHub; other hosts get the change itself.
export async function onGithub(env: FixEnv, app: App): Promise<boolean> {
    if (!app.remote) return false
    const url =
        (await readOwnerOut(env, app.path, ['remote', 'get-url', 'origin']))
        ?? ''
    const host =
        /^(?:[\w.-]+@)?([\w.-]+):(?!\/)/.exec(url)?.[1]
        ?? /^[a-z+]+:\/\/(?:[^/@]+@)?([^/:]+)/.exec(url)?.[1]
    return (
        host === undefined
        || [
            'github.com',
            'ssh.github.com',
            process.env.GH_HOST?.toLowerCase(),
        ].includes(host.toLowerCase())
    )
}

export async function hasWorkflow(
    env: FixEnv,
    dir: string,
    ref: string,
): Promise<boolean> {
    const listed = await git(env, dir, [
        'ls-tree',
        '--name-only',
        '-z',
        ref,
        '.github/workflows/',
    ])
    return listed.stdout.split('\0').some((name) => /\.ya?ml$/.test(name))
}

// What the branch holds there: '' when it is not there, null when it holds anyone else's work.
async function ownTip(
    env: FixEnv,
    app: App,
    dir: string,
    branch: string,
): Promise<string | null> {
    const from = await addressFor(env, app, Boolean(app.remote))
    if (!from) return null
    const ref = `refs/heads/${branch}`
    const listed = await git(env, dir, ['ls-remote', '--', from, ref])
    if (listed.code !== 0) return null
    const sha = listed.stdout.split(/\s/)[0] ?? ''
    if (!sha) return ''
    const fetched = await git(env, dir, [
        'fetch',
        '-q',
        '--no-write-fetch-head',
        '--',
        from,
        ref,
    ])
    if (fetched.code !== 0) return null
    const committers = await git(env, dir, [
        'log',
        '--format=%ce',
        sha,
        '--not',
        `${app.remote ? 'upstream' : 'origin'}/${app.defaultBranch}`,
    ])
    if (committers.code !== 0) return null
    return (
            committers.stdout
                .split('\n')
                .filter(Boolean)
                .every((email) => email === OWN_EMAIL)
        ) ?
            sha
        :   null
}

const NAMES = 9

// Pushes over nothing but the tool's own commits: beside anyone else's, on a name of its own.
export async function pushBranch(
    env: FixEnv,
    app: App,
    dir: string,
    branch: string,
): Promise<{ branch: string } | { error: string }> {
    const to = await addressFor(env, app, Boolean(app.remote))
    if (!to) return { error: 'the app has no address to send to' }
    const reached = await git(env, dir, ['ls-remote', '--heads', '--', to])
    if (reached.code !== 0)
        return { error: reached.stderr.trim().slice(0, 400) }
    for (let n = 1; n <= NAMES; n++) {
        const name = n === 1 ? branch : `${branch}-${n}`
        const tip = await ownTip(env, app, dir, name)
        if (tip === null) continue
        const result = await push(env, app, dir, Boolean(app.remote), [
            `--force-with-lease=refs/heads/${name}:${tip}`,
            `${branch}:refs/heads/${name}`,
        ])
        if (result.code === 0) return { branch: name }
        const error = (result.stderr || result.stdout).trim()
        if (!/stale info/.test(error)) return { error: error.slice(0, 400) }
    }
    return { error: 'every name for this change holds work of someone else' }
}

export async function deleteRemoteBranch(
    env: FixEnv,
    app: App,
    dir: string,
    branch: string,
): Promise<void> {
    const tip = await ownTip(env, app, dir, branch)
    if (!tip) return
    await push(env, app, dir, Boolean(app.remote), [
        `--force-with-lease=refs/heads/${branch}:${tip}`,
        `:refs/heads/${branch}`,
    ])
}

// Closes the proposal; its branch goes only when nobody else worked on it.
export async function closeProposal(
    env: FixEnv,
    app: App,
    dir: string,
    url: string,
    branch: string | null,
): Promise<ExecResult> {
    const closed = await gh(env, ['pr', 'close', url])
    if (closed.code === 0 && branch)
        await deleteRemoteBranch(env, app, dir, branch)
    return closed
}

const NO_GH =
    /gh auth login|not logged in|authentication|HTTP 401|bad credentials|known GitHub host/i

export async function openPullRequest(
    env: FixEnv,
    app: App,
    branch: string,
    title: string,
    body: string,
): Promise<{ url: string } | { error: string; unusable?: boolean }> {
    const result = await gh(env, [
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
    if (!/already exists/.test(error))
        return { error, unusable: Boolean(result.missing) || NO_GH.test(error) }
    const open = await gh(env, [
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
    const edited = await gh(env, [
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
    url: string,
    workflow: boolean,
    // Throws to end the wait.
    stillWanted?: () => void,
): Promise<ChecksResult> {
    if (!workflow) return { state: 'none', failing: [] }
    const sleep =
        env.sleep
        ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)))
    const deadline =
        env.ctx.now().getTime() + (env.checksDeadlineMs ?? 20 * 60_000)
    for (;;) {
        const result = await gh(env, [
            'pr',
            'checks',
            url,
            '--json',
            'name,bucket,state',
        ])
        stillWanted?.()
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
    url: string,
    matchHead?: string,
): Promise<{ sha: string } | { error: string; unread?: true }> {
    const merged = await gh(
        env,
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
    const view = await gh(env, [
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
    return {
        error: 'merged, but the merge commit could not be read',
        unread: true,
    }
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

export async function defaultBranchCiRed(
    env: FixEnv,
    app: App,
): Promise<{ red: boolean; known: boolean; detail: string }> {
    const result = await gh(env, [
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
