import type { Ctx } from '../../core/ctx.ts'

export type DeployRecord = {
    title: string
    sha: string
    mergedAt: string
    expect: string | null
    status: 'waiting' | 'verified' | 'unhealthy' | 'late' | 'skipped'
    failures: number
    problems: string[]
}

export type Deploys = Record<string, DeployRecord>

const key = (appId: string): string => `prod-deploys-${appId}`

export async function readDeploys(ctx: Ctx, appId: string): Promise<Deploys> {
    const entry = await ctx.cache.read(key(appId))
    if (!entry) return {}
    try {
        return JSON.parse(entry.text) as Deploys
    } catch {
        return {}
    }
}

export async function writeDeploys(
    ctx: Ctx,
    appId: string,
    deploys: Deploys,
): Promise<void> {
    await ctx.cache.write(key(appId), JSON.stringify(deploys))
}
