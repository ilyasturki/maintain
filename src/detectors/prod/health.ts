import type { Ctx } from '../../core/ctx.ts'
import type { App } from '../../core/registry.ts'
import { loadProdConfig } from '../../core/prod-config.ts'
import { checkContent } from './content.ts'
import { checkDown } from './down.ts'
import { inputFor } from './common.ts'
import { sameVersion } from './repo-version.ts'
import { snapshotOf } from './snapshot.ts'

export type Health = {
    watched: boolean
    healthy: boolean
    problems: string[]
    shows: boolean | null
    deployed: string | null
}

export type HealthOptions = {
    since: Date
    mergedSha?: string
    expectVersion?: string
    isNewer?: (deployed: string) => Promise<boolean>
}

function numbers(version: string): number[] {
    return version
        .replace(/^v/, '')
        .split(/[.+-]/)
        .map((part) => Number.parseInt(part, 10))
        .filter((n) => Number.isFinite(n))
}

export function atLeast(deployed: string, expected: string): boolean {
    const a = numbers(deployed)
    const b = numbers(expected)
    for (let i = 0; i < Math.max(a.length, b.length); i++) {
        const x = a[i] ?? 0
        const y = b[i] ?? 0
        if (x !== y) return x > y
    }
    return true
}

export async function productionHealthySince(
    ctx: Ctx,
    app: App,
    options: HealthOptions,
): Promise<Health> {
    const unwatched: Health = {
        watched: false,
        healthy: true,
        problems: [],
        shows: null,
        deployed: null,
    }
    const config = await loadProdConfig(ctx, app, ctx.configDir)
    if (!config) return unwatched
    const input = await inputFor(app, ctx)
    if (!input) return unwatched
    const problems: string[] = []
    const down = await checkDown(input, null)
    for (const f of down.findings) problems.push(f.title)
    for (const f of await checkContent(input)) problems.push(f.title)
    let shows: boolean | null = null
    let deployedValue: string | null = null
    const expected =
        config.version?.compare === 'sha' ?
            options.mergedSha
        :   options.expectVersion
    if (config.version && expected) {
        const snap = await snapshotOf(ctx, app, config)
        deployedValue = snap.version?.value ?? null
        shows =
            deployedValue !== null
            && (config.version.compare === 'sha' ?
                sameVersion('sha', deployedValue, expected)
            :   atLeast(deployedValue, expected))
        if (!shows && deployedValue !== null && options.isNewer)
            shows = await options.isNewer(deployedValue)
        if (!shows)
            problems.push(
                config.version.compare === 'sha' ?
                    `production does not run ${expected.slice(0, 7)} yet since ${options.since.toISOString()}`
                :   `production does not run ${expected} yet since ${options.since.toISOString()}`,
            )
    }
    return {
        watched: true,
        healthy: problems.length === 0,
        problems,
        shows,
        deployed: deployedValue,
    }
}
