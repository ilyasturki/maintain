import type { Detector } from '../../core/detector.ts'
import { DAY_MS } from '../ci/gh.ts'
import { git, remoteBranchRef } from './git.ts'

export const UNPUSHED_DAYS = 3

export const unpushed: Detector = {
    id: 'hygiene/unpushed',
    watcher: 'hygiene',
    ofFolder: true,
    title: 'Commits reach the remote',
    applies: (app) => app.remote !== null,
    async run(app, ctx) {
        const ref = await remoteBranchRef(ctx, app)
        if (!ref) return []
        const out = await git(ctx, app, [
            'log',
            `${ref}..${app.defaultBranch}`,
            '--format=%H %ct',
        ])
        const commits = (out ?? '')
            .split('\n')
            .filter(Boolean)
            .map((line) => {
                const [sha = '', seconds = '0'] = line.split(' ')
                return { sha, at: Number(seconds) * 1000 }
            })
        if (commits.length === 0) return []
        const oldest = Math.min(...commits.map((c) => c.at))
        if (ctx.now().getTime() - oldest <= UNPUSHED_DAYS * DAY_MS) return []
        return [
            {
                kind: 'unpushed',
                subject: app.defaultBranch,
                severity: 'low',
                title: `${commits.length} unpushed commit${commits.length === 1 ? '' : 's'} on ${app.defaultBranch}`,
                detail: `${app.name} has ${commits.length} commits on ${app.defaultBranch} that are not on origin, the oldest from ${new Date(oldest).toISOString()}.`,
                evidence: {
                    count: commits.length,
                    oldest: new Date(oldest).toISOString(),
                    head: commits[0]?.sha ?? null,
                },
                fix: 'none',
            },
        ]
    },
}
