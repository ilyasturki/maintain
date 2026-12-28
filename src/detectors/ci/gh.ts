import type { Ctx } from '../../core/ctx.ts'
import { safeGit } from '../../core/git.ts'
import type { App } from '../../core/registry.ts'

export const DAY_MS = 86_400_000

export type GhRun = {
    id: number
    workflowId: number
    workflow: string
    path: string
    sha: string
    branch: string
    event: string
    status: string
    conclusion: string | null
    attempt: number
    url: string
    title: string
    createdAt: string
    updatedAt: string
}

export type GhJob = {
    id: number
    name: string
    conclusion: string | null
    failedSteps: string[]
}

export type GhPull = {
    number: number
    title: string
    author: string
    authorType: string
    own: boolean
    draft: boolean
    createdAt: string
    updatedAt: string
    url: string
    sha: string
}

export const RED_CONCLUSIONS = ['failure', 'timed_out', 'startup_failure']

export class GhError extends Error {}

export const GH_NO_ANSWER =
    'GitHub does not answer for its remote (not found or no access)'

export async function githubRepo(app: App, ctx: Ctx): Promise<string | null> {
    if (!app.remote) return null
    const result = await safeGit(ctx, app.path, ['remote', 'get-url', 'origin'])
    if (result.code !== 0) return null
    const host =
        /^(?:[\w.-]+@)?([\w.-]+):(?!\/)/.exec(result.stdout.trim())?.[1]
        ?? /^[a-z+]+:\/\/(?:[^/@]+@)?([^/:]+)/.exec(result.stdout.trim())?.[1]
    return host?.toLowerCase() === 'github.com' ? app.remote : null
}

export async function gh(ctx: Ctx, args: string[]): Promise<string> {
    const result = await ctx.exec('gh', args, { timeoutMs: 60_000 })
    if (result.missing)
        throw new GhError(
            'gh is not installed: the CI and hygiene detectors read GitHub through it',
        )
    if (result.timedOut) throw new GhError(`gh ${args[0]} timed out`)
    if (result.code === 0) return result.stdout
    const stderr = result.stderr.trim()
    if (
        /not logged in|gh auth login|authentication|GH_TOKEN|HTTP 401|Bad credentials/i.test(
            stderr,
        )
    )
        throw new GhError(
            'gh is not logged in: run `gh auth login`, or connect GitHub again',
        )
    const failure = `gh ${args.slice(0, 2).join(' ')} failed: ${stderr || `exit ${result.code}`}`
    if (/HTTP 404|Not Found/i.test(stderr))
        throw new GhError(`${GH_NO_ANSWER}\n${failure}`)
    throw new GhError(failure)
}

export async function ghJson<T>(ctx: Ctx, args: string[]): Promise<T> {
    const text = await gh(ctx, args)
    try {
        return JSON.parse(text) as T
    } catch {
        throw new GhError(`gh ${args.slice(0, 2).join(' ')} returned no JSON`)
    }
}

type ApiRun = {
    id: number
    name: string | null
    workflow_id: number
    path: string
    head_sha: string
    head_branch: string | null
    event: string
    status: string
    conclusion: string | null
    run_attempt: number
    html_url: string
    display_title: string
    created_at: string
    updated_at: string
}

function toRun(run: ApiRun, branch: string): GhRun {
    return {
        id: run.id,
        workflowId: run.workflow_id,
        workflow: run.name ?? run.path,
        path: run.path.replace(/@.*$/, ''),
        sha: run.head_sha,
        branch: run.head_branch ?? branch,
        event: run.event,
        status: run.status,
        conclusion: run.conclusion,
        attempt: run.run_attempt,
        url: run.html_url,
        title: run.display_title,
        createdAt: run.created_at,
        updatedAt: run.updated_at,
    }
}

export async function listRuns(
    ctx: Ctx,
    repo: string,
    branch: string,
): Promise<GhRun[]> {
    const data = await ghJson<{ workflow_runs: ApiRun[] }>(ctx, [
        'api',
        `repos/${repo}/actions/runs?branch=${encodeURIComponent(branch)}&per_page=100`,
    ])
    return data.workflow_runs.map((run) => toRun(run, branch))
}

export async function listAllRuns(ctx: Ctx, repo: string): Promise<GhRun[]> {
    const data = await ghJson<{ workflow_runs: ApiRun[] }>(ctx, [
        'api',
        `repos/${repo}/actions/runs?per_page=100`,
    ])
    return data.workflow_runs.map((run) => toRun(run, ''))
}

export function byWorkflow(runs: GhRun[]): Map<string, GhRun[]> {
    const groups = new Map<string, GhRun[]>()
    for (const run of runs) {
        if (run.event === 'dynamic') continue
        const list = groups.get(run.path) ?? []
        list.push(run)
        groups.set(run.path, list)
    }
    for (const list of groups.values())
        list.sort((a, b) => a.createdAt.localeCompare(b.createdAt))
    return groups
}

export async function listJobs(
    ctx: Ctx,
    repo: string,
    runId: number,
): Promise<GhJob[]> {
    const data = await ghJson<{
        jobs: {
            id: number
            name: string
            conclusion: string | null
            steps?: { name: string; conclusion: string | null }[]
        }[]
    }>(ctx, ['api', `repos/${repo}/actions/runs/${runId}/jobs?per_page=100`])
    return data.jobs.map((job) => ({
        id: job.id,
        name: job.name,
        conclusion: job.conclusion,
        failedSteps: (job.steps ?? [])
            .filter((step) => step.conclusion === 'failure')
            .map((step) => step.name),
    }))
}

export async function listPulls(ctx: Ctx, repo: string): Promise<GhPull[]> {
    const own = (await ctx.signIn?.())?.login
    const pulls = await ghJson<
        {
            number: number
            title: string
            user: { login: string; type: string } | null
            draft: boolean
            created_at: string
            updated_at: string
            html_url: string
            head: { sha: string }
        }[]
    >(ctx, ['api', `repos/${repo}/pulls?state=open&per_page=100`])
    return pulls.map((pull) => ({
        number: pull.number,
        title: pull.title,
        author: pull.user?.login ?? 'unknown',
        authorType: pull.user?.type ?? 'User',
        own: Boolean(own) && pull.user?.login === own,
        draft: pull.draft,
        createdAt: pull.created_at,
        updatedAt: pull.updated_at,
        url: pull.html_url,
        sha: pull.head.sha,
    }))
}

export type ChecksState = {
    state: 'green' | 'red' | 'pending' | 'none'
    failing: string[]
}

export async function checksState(
    ctx: Ctx,
    repo: string,
    sha: string,
): Promise<ChecksState> {
    const data = await ghJson<{
        check_runs: {
            name: string
            status: string
            conclusion: string | null
        }[]
    }>(ctx, ['api', `repos/${repo}/commits/${sha}/check-runs?per_page=100`])
    const runs = data.check_runs
    if (runs.length === 0) return { state: 'none', failing: [] }
    const failing = runs
        .filter(
            (run) =>
                run.status === 'completed'
                && run.conclusion !== 'success'
                && run.conclusion !== 'skipped'
                && run.conclusion !== 'neutral',
        )
        .map((run) => run.name)
    if (failing.length > 0) return { state: 'red', failing }
    if (runs.some((run) => run.status !== 'completed'))
        return { state: 'pending', failing: [] }
    return { state: 'green', failing: [] }
}

export function ageDays(now: Date, iso: string): number {
    return Math.floor((now.getTime() - Date.parse(iso)) / DAY_MS)
}

export function isBot(pull: GhPull): boolean {
    return (
        !pull.own
        && (pull.authorType === 'Bot'
            || /\[bot\]$|^dependabot/i.test(pull.author))
    )
}
