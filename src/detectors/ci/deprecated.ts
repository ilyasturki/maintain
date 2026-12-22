import type { Detector } from '../../core/detector.ts'
import type { RawFinding } from '../../core/finding.ts'
import { DEPRECATION_PATTERN } from './classes.ts'
import { byWorkflow, ghJson, githubRepo, listJobs, listRuns } from './gh.ts'
import { titles } from '../titles.ts'

export const ciDeprecatedRuntime: Detector = {
    id: 'ci/deprecated-runtime',
    watcher: 'ci',
    title: 'Workflows use supported runtimes',
    applies: (app) => app.remote !== null,
    async run(app, ctx) {
        const repo = await githubRepo(app, ctx)
        if (!repo) return []
        const out: RawFinding[] = []
        for (const [path, list] of byWorkflow(
            await listRuns(ctx, repo, app.defaultBranch),
        )) {
            const last = list.findLast((r) => r.status === 'completed')
            if (!last) continue
            const messages = new Set<string>()
            for (const job of await listJobs(ctx, repo, last.id)) {
                const annotations = await ghJson<{ message?: string }[]>(ctx, [
                    'api',
                    `repos/${repo}/check-runs/${job.id}/annotations`,
                ])
                for (const note of annotations)
                    if (note.message && DEPRECATION_PATTERN.test(note.message))
                        messages.add(note.message.trim())
            }
            if (messages.size === 0) continue
            const file = path.split('/').pop() ?? path
            out.push({
                kind: 'deprecated-runtime',
                subject: path,
                severity: 'low',
                title: titles.checksRetiring(),
                detail: `GitHub annotates the latest ${file} run with a deprecation: ${[...messages][0]}`,
                evidence: {
                    class: 'deprecated-runtime',
                    workflow: path,
                    runId: last.id,
                    url: last.url,
                    messages: [...messages].toSorted().slice(0, 5),
                },
                fix: 'agent',
            })
        }
        return out
    },
}
