import type { Ctx } from '../../core/ctx.ts'
import type { App } from '../../core/registry.ts'
import { loadProdConfig } from '../../core/prod-config.ts'
import { checkContent } from './content.ts'
import { checkDown } from './down.ts'
import { inputFor } from './common.ts'
import { sameVersion } from './repo-version.ts'
import { snapshotOf } from './snapshot.ts'

export type Health = { watched: boolean; healthy: boolean; problems: string[] }

export async function productionHealthySince(
    ctx: Ctx,
    app: App,
    options: { since: Date; mergedSha?: string },
): Promise<Health> {
    const config = await loadProdConfig(ctx, app, ctx.configDir)
    if (!config) return { watched: false, healthy: true, problems: [] }
    const input = await inputFor(app, ctx)
    if (!input) return { watched: false, healthy: true, problems: [] }
    const problems: string[] = []
    const down = await checkDown(input, null)
    for (const f of down.findings) problems.push(f.title)
    for (const f of await checkContent(input)) problems.push(f.title)
    if (config.version?.compare === 'sha' && options.mergedSha) {
        const snap = await snapshotOf(ctx, app, config)
        const deployed = snap.version?.value
        if (!deployed || !sameVersion('sha', deployed, options.mergedSha))
            problems.push(
                `production does not run ${options.mergedSha.slice(0, 7)} yet since ${options.since.toISOString()}`,
            )
    }
    return { watched: true, healthy: problems.length === 0, problems }
}
