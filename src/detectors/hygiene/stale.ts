import type { Detector } from '../../core/detector.ts'
import { DAY_MS } from '../ci/gh.ts'
import { lastCommitTime } from './git.ts'

export const STALE_DAYS = 90

export const stale: Detector = {
    id: 'hygiene/stale',
    watcher: 'hygiene',
    title: 'Active apps see commits',
    applies: (app) => app.tier === 'prod' || app.tier === 'side',
    async run(app, ctx) {
        const last = await lastCommitTime(ctx, app)
        if (!last) return []
        const days = Math.floor((ctx.now().getTime() - last.getTime()) / DAY_MS)
        if (days < STALE_DAYS) return []
        return [
            {
                kind: 'stale',
                subject: 'activity',
                severity: 'low',
                title: `No commit for ${days} days on a ${app.tier} app`,
                detail: `${app.name} is tier ${app.tier} but nothing was committed since ${last.toISOString().slice(0, 10)}. If it is finished, set its tier to archived: every watcher but security then leaves it alone.`,
                evidence: {
                    lastCommit: last.toISOString(),
                    tier: app.tier,
                    suggestedTier: 'archived',
                },
                fix: 'none',
            },
        ]
    },
}
