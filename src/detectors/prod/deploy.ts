import type { Detector } from '../../core/detector.ts'
import { finding, inputFor, isWatched, label } from './common.ts'
import { readDeploys, writeDeploys } from './deploys.ts'
import { atLeast } from './health.ts'
import { sameVersion } from './repo-version.ts'
import { snapshotOf } from './snapshot.ts'

export const deploy: Detector = {
    id: 'prod/deploy',
    watcher: 'prod',
    title: 'A merged change reached production',
    applies: () => true,
    active: isWatched,
    async run(app, ctx) {
        const input = await inputFor(app, ctx)
        if (!input?.config.version) return []
        const records = await readDeploys(ctx, app.id)
        const late = Object.entries(records).filter(
            ([, record]) => record.status === 'late',
        )
        if (late.length === 0) return []
        const snap = await snapshotOf(ctx, app, input.config)
        const deployed = snap.version?.value ?? null
        const out = []
        let changed = false
        for (const [id, record] of late) {
            const expected = record.expect ?? record.sha
            const shows =
                deployed !== null
                && (input.config.version.compare === 'sha' ?
                    sameVersion('sha', deployed, expected)
                :   atLeast(deployed, expected))
            if (shows) {
                record.status = 'verified'
                changed = true
                continue
            }
            const name = label(input.config.urls[0] as string)
            out.push(
                finding(
                    'undeployed',
                    id,
                    'low',
                    `Merged but not deployed yet: ${record.title}`,
                    `${name} still does not show the version merged at ${record.mergedAt}.`,
                    { mergedAt: record.mergedAt, expected, deployed },
                ),
            )
        }
        if (changed) await writeDeploys(ctx, app.id, records)
        return out
    },
}
