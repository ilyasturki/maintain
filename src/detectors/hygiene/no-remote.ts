import type { Detector } from '../../core/detector.ts'
import { hasOrigin } from './git.ts'

export const noRemote: Detector = {
    id: 'hygiene/no-remote',
    watcher: 'hygiene',
    title: 'Repository has an origin remote',
    applies: () => true,
    async run(app, ctx) {
        if (await hasOrigin(ctx, app)) return []
        return [
            {
                kind: 'no-remote',
                subject: 'origin',
                severity: 'medium',
                title: 'No origin remote: nothing backs this repository up',
                detail: `${app.name} has no origin remote, so its history exists only on this disk.`,
                evidence: { root: app.path },
                fix: 'none',
            },
        ]
    },
}
