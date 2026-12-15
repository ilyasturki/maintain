import type { Ctx } from '../../core/ctx.ts'
import type { RawFinding } from '../../core/finding.ts'
import { DAY_MS } from '../../core/settings.ts'

export const VERIFY_ROUNDS = 3
export const VERIFY_GAP_MS = 30_000

export type Pending = {
    action: 'deploy_detected'
    detail: { from: string; to: string }
}

export type Verify = {
    from: string
    to: string
    left: number
    nextAt: string
}

export type ProdState = {
    fails: Record<string, { n: number; since: string; last?: string }>
    version: string | null
    verify: Verify | null
    pending: Pending[]
}

const EMPTY: ProdState = { fails: {}, version: null, verify: null, pending: [] }

export async function readState(ctx: Ctx, appId: string): Promise<ProdState> {
    const entry = await ctx.cache.read(`prod-state-${appId}`)
    if (!entry) return structuredClone(EMPTY)
    try {
        return { ...structuredClone(EMPTY), ...JSON.parse(entry.text) }
    } catch {
        return structuredClone(EMPTY)
    }
}

export async function writeState(
    ctx: Ctx,
    appId: string,
    state: ProdState,
): Promise<void> {
    await ctx.cache.write(`prod-state-${appId}`, JSON.stringify(state))
}

type Slow = { hash: string; findings: RawFinding[] }

// Slow checks run at most once a day, except while a deploy is being verified.
export async function slow(
    ctx: Ctx,
    appId: string,
    name: string,
    hash: string,
    compute: () => Promise<RawFinding[]>,
): Promise<RawFinding[]> {
    const key = `prod-slow-${appId}-${name}`
    const state = await readState(ctx, appId)
    const cached = await ctx.cache.read(key)
    if (cached && !state.verify) {
        try {
            const value = JSON.parse(cached.text) as Slow
            if (
                value.hash === hash
                && ctx.now().getTime() - cached.at.getTime() < DAY_MS
            )
                return value.findings
        } catch {
            // recompute below
        }
    }
    const findings = await compute()
    await ctx.cache.write(key, JSON.stringify({ hash, findings }))
    return findings
}
