import type { Ctx } from '../../core/ctx.ts'
import type { Detector } from '../../core/detector.ts'
import type { RawFinding } from '../../core/finding.ts'
import type { Recipe } from '../../core/recipe.ts'
import type { App } from '../../core/registry.ts'
import { dirOf, repoFiles } from '../deps/files.ts'
import { npmInstallRecipe } from '../deps/lockfile.ts'
import { nixHashFiles, refreshingNixHash } from '../deps/nix-hash.ts'
import { NPM_LOCKFILES } from '../deps/npm-lock.ts'
import { classifyLog } from './classes.ts'
import {
    GhError,
    RED_CONCLUSIONS,
    type GhRun,
    byWorkflow,
    gh,
    githubRepo,
    listAllRuns,
    listJobs,
} from './gh.ts'
import { cleanLog } from './log.ts'
import { titles } from '../titles.ts'

export const UPDATE_BRANCH_FAILURES = 3
const UPDATE_BRANCH =
    /(?:^|[/_-])(?:update|updates|bump|autoupdate|bot)(?:[/_-]|$)/i

const STALE_LOCKFILE =
    /lockfile had changes, but lockfile is frozen|ERR_PNPM_OUTDATED_LOCKFILE|Cannot install with "frozen-lockfile"|npm ci[\s\S]{0,200}(?:in sync|package-lock\.json)|Cargo\.lock[\s\S]{0,120}(?:needs to be updated|--locked)/i

type Cause = {
    cause: 'nix-hash' | 'lockfile' | 'other'
    steps: string[]
    recipe: Recipe | null
}

async function readCause(
    app: App,
    ctx: Ctx,
    repo: string,
    run: GhRun,
): Promise<Cause> {
    let lines: string[] = []
    let steps: string[] = []
    try {
        lines = cleanLog(
            await gh(ctx, [
                'run',
                'view',
                String(run.id),
                '-R',
                repo,
                '--log-failed',
            ]),
        )
        steps = (await listJobs(ctx, repo, run.id))
            .filter((job) => job.failedSteps.length > 0)
            .flatMap((job) => job.failedSteps.map((s) => `${job.name}: ${s}`))
    } catch (error) {
        if (!(error instanceof GhError)) throw error
    }
    const log = lines.slice(-5000).join('\n')
    const files = await repoFiles(ctx, app)
    if (classifyLog(log) === 'nix-hash-mismatch') {
        const nixFiles = await nixHashFiles(ctx, app, files)
        return {
            cause: 'nix-hash',
            steps,
            recipe:
                nixFiles.length > 0 ?
                    { commands: [], allowedPaths: [], network: true }
                :   null,
        }
    }
    if (STALE_LOCKFILE.test(log)) {
        const lock = files.find((file) =>
            (NPM_LOCKFILES as readonly string[]).includes(
                file.split('/').pop() ?? '',
            ),
        )
        if (!lock) return { cause: 'lockfile', steps, recipe: null }
        const name = lock.split('/').pop() ?? ''
        const pm =
            name === 'package-lock.json' ? 'npm'
            : name === 'pnpm-lock.yaml' ? 'pnpm'
            : 'bun'
        return {
            cause: 'lockfile',
            steps,
            recipe: npmInstallRecipe(pm, dirOf(lock), lock),
        }
    }
    return { cause: 'other', steps, recipe: null }
}

export const ciUpdateBranchRed: Detector = {
    id: 'ci/update-branch-red',
    watcher: 'ci',
    title: 'Update branches do not keep failing',
    applies: (app) => app.remote !== null,
    async run(app, ctx) {
        const repo = await githubRepo(app, ctx)
        if (!repo) return []
        const runs = (await listAllRuns(ctx, repo)).filter(
            (run) =>
                run.branch !== app.defaultBranch
                && UPDATE_BRANCH.test(run.branch)
                && run.status === 'completed',
        )
        const branches = [...new Set(runs.map((run) => run.branch))].toSorted()
        const findings: RawFinding[] = []
        for (const branch of branches) {
            const failing = [
                ...byWorkflow(runs.filter((run) => run.branch === branch)),
            ].flatMap(([path, list]) => {
                const last = list.slice(-UPDATE_BRANCH_FAILURES)
                return (
                        last.length === UPDATE_BRANCH_FAILURES
                            && last.every((run) =>
                                RED_CONCLUSIONS.includes(run.conclusion ?? ''),
                            )
                    ) ?
                        [{ path, workflow: list[0]!.workflow, last }]
                    :   []
            })
            if (failing.length === 0) continue
            const names = failing.map((entry) => entry.workflow)
            const why = await readCause(
                app,
                ctx,
                repo,
                failing[0]!.last.at(-1) as GhRun,
            )
            const named =
                why.steps.length > 0 ?
                    ` The failing step: ${why.steps.join('; ')}.`
                :   ''
            const advice =
                why.recipe ?
                    why.cause === 'nix-hash' ?
                        ' Its nix hash was left stale: the fix refreshes it on the branch.'
                    :   ' Its lockfile was left stale: the fix regenerates it on the branch.'
                :   `${named} The cause is not a stale hash or lockfile, so this one is yours.`
            findings.push({
                kind: 'update-branch-red',
                subject: branch,
                severity: app.tier === 'prod' ? 'medium' : 'low',
                title: titles.updatesStuck(UPDATE_BRANCH_FAILURES),
                detail: `${names.join(', ')} failed ${UPDATE_BRANCH_FAILURES} times in a row on ${branch}, so its updates never reach ${app.defaultBranch}.${advice}`,
                evidence: {
                    branch,
                    cause: why.cause,
                    failingSteps: why.steps,
                    workflows: failing.map((entry) => ({
                        workflow: entry.workflow,
                        path: entry.path,
                        failedSince: entry.last[0]!.createdAt,
                        runs: entry.last.map((run) => ({
                            id: run.id,
                            url: run.url,
                            createdAt: run.createdAt,
                            conclusion: run.conclusion,
                        })),
                    })),
                },
                fix: why.recipe ? 'deterministic' : 'none',
                ...(why.recipe ? { recipe: why.recipe } : {}),
            })
        }
        return refreshingNixHash(ctx, app, await repoFiles(ctx, app), findings)
    },
}
