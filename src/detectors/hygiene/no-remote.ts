import type { Detector } from '../../core/detector.ts'
import { workflowFiles } from '../ci/repo.ts'
import { hasOrigin } from './git.ts'

export const noRemote: Detector = {
    id: 'hygiene/no-remote',
    watcher: 'hygiene',
    ofFolder: true,
    title: 'Repository has an origin remote',
    applies: () => true,
    async run(app, ctx) {
        if (await hasOrigin(ctx, app)) return []
        const workflows = await workflowFiles(app, ctx)
        const unrun =
            workflows.length === 0 ?
                ''
            :   ` Its ${workflows.length} workflow${workflows.length === 1 ? '' : 's'} can never run for the same reason.`
        return [
            {
                kind: 'no-remote',
                subject: 'origin',
                severity: 'medium',
                title: 'No origin remote: nothing backs this repository up',
                detail: `${app.name} has no origin remote, so its history exists only on this disk.${unrun}`,
                evidence: { root: app.path, workflows },
                fix: 'none',
            },
        ]
    },
}
