import type { Detector } from '../../core/detector.ts'
import { DAY_MS, githubRepo, listRuns } from './gh.ts'
import { commitsSince, workflowFiles } from './repo.ts'

const WINDOW_DAYS = 7

export const ciSilent: Detector = {
    id: 'ci/silent',
    watcher: 'ci',
    title: 'Workflows run when commits land',
    applies: (app) => app.remote !== null,
    async run(app, ctx) {
        const repo = await githubRepo(app, ctx)
        if (!repo) return []
        const workflows = await workflowFiles(app, ctx)
        if (workflows.length === 0) return []
        const commits = await commitsSince(app, ctx, WINDOW_DAYS)
        if (commits === 0) return []
        const runs = await listRuns(ctx, repo, app.defaultBranch)
        const cutoff = ctx.now().getTime() - WINDOW_DAYS * DAY_MS
        if (runs.some((run) => Date.parse(run.createdAt) >= cutoff)) return []
        const last =
            runs
                .map((r) => r.createdAt)
                .toSorted()
                .pop() ?? null
        return [
            {
                kind: 'silent',
                subject: 'actions',
                severity: 'high',
                title: `No CI run for ${commits} commit${commits === 1 ? '' : 's'} in ${WINDOW_DAYS} days`,
                detail: `${app.name} has workflows and ${commits} new commits on ${app.defaultBranch}, but GitHub created no run: check billing, that the workflows are enabled and that Actions is on.`,
                evidence: {
                    workflows,
                    commits,
                    windowDays: WINDOW_DAYS,
                    lastRun: last,
                },
                fix: 'manual',
            },
        ]
    },
}
