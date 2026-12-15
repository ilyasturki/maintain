import type { Detector } from '../../core/detector.ts'
import type { RawFinding } from '../../core/finding.ts'
import { RED_CONCLUSIONS, byWorkflow, githubRepo, listAllRuns } from './gh.ts'

export const UPDATE_BRANCH_FAILURES = 3
const UPDATE_BRANCH =
    /(?:^|[/_-])(?:update|updates|bump|autoupdate|bot)(?:[/_-]|$)/i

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
            findings.push({
                kind: 'update-branch-red',
                subject: branch,
                severity: app.tier === 'prod' ? 'medium' : 'low',
                title: `Update branch ${branch} has failed its last ${UPDATE_BRANCH_FAILURES} runs`,
                detail: `${names.join(', ')} failed ${UPDATE_BRANCH_FAILURES} times in a row on ${branch}, so its updates never reach ${app.defaultBranch}.`,
                evidence: {
                    branch,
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
                fix: 'none',
            })
        }
        return findings
    },
}
