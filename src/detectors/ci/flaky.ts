import type { Detector } from '../../core/detector.ts'
import type { RawFinding } from '../../core/finding.ts'
import type { Json } from '../../core/types.ts'
import { byWorkflow, githubRepo, listRuns, RED_CONCLUSIONS } from './gh.ts'

const WINDOW = 20
const MIN_PAIRS = 2

export const ciFlaky: Detector = {
    id: 'ci/flaky',
    watcher: 'ci',
    title: 'Workflows do not need reruns to pass',
    applies: (app) => app.remote !== null,
    async run(app, ctx) {
        const repo = await githubRepo(app, ctx)
        if (!repo) return []
        const out: RawFinding[] = []
        for (const [path, list] of byWorkflow(
            await listRuns(ctx, repo, app.defaultBranch),
        )) {
            const runs = list
                .filter((r) => r.status === 'completed')
                .slice(-WINDOW)
            const pairs: Json[] = []
            for (const sha of new Set(runs.map((r) => r.sha))) {
                const same = runs.filter((r) => r.sha === sha)
                const failed = same.find(
                    (r) =>
                        r.conclusion && RED_CONCLUSIONS.includes(r.conclusion),
                )
                const passed = same.find(
                    (r, index) =>
                        r.conclusion === 'success'
                        && (r.attempt > 1
                            || (failed !== undefined
                                && same.indexOf(failed) < index)),
                )
                if (!passed) continue
                pairs.push({
                    sha,
                    failedRun: failed?.id ?? passed.id,
                    passedRun: passed.id,
                    via:
                        failed && failed.id !== passed.id ? 'new run' : 'rerun',
                })
            }
            if (pairs.length < MIN_PAIRS) continue
            const file = path.split('/').pop() ?? path
            out.push({
                kind: 'flaky',
                subject: path,
                severity: 'low',
                title: `${file} is flaky: ${pairs.length} reruns passed in the last ${runs.length} runs`,
                detail: `${file} went red then green on the same commit ${pairs.length} times in its last ${runs.length} runs on ${app.defaultBranch}.`,
                evidence: { workflow: path, runs: runs.length, pairs },
                fix: 'none',
            })
        }
        return out
    },
}
