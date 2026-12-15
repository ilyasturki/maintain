import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Ctx } from '../core/ctx.ts'
import { ConfigError, UsageError } from '../core/errors.ts'
import { resolvePolicy } from '../core/policy.ts'
import {
    COMPARES,
    type Compare,
    type ProdApp,
    loadProdConfig,
    loadProdGlobal,
    parseProdGlobal,
    withProdBlock,
    withoutProdBlock,
} from '../core/prod-config.ts'
import { type App, remoteHomepage } from '../core/registry.ts'
import { parseToml } from '../core/toml.ts'
import { PROD_CHECKS } from '../detectors/prod/index.ts'
import type { RawFinding } from '../core/finding.ts'

export type ProdFlags = {
    paths: string[]
    expect?: string
    versionPath?: string
    versionKey?: string
    compare?: string
    yes: boolean
}

export type CheckLine = {
    id: string
    ok: boolean
    skipped: boolean
    findings: { severity: string; title: string }[]
    note: string | null
}

export type CheckReport = {
    app: string
    requests: number
    tlsHandshakes: number
    checks: CheckLine[]
}

export function counting(ctx: Ctx): {
    ctx: Ctx
    count: () => { requests: number; tlsHandshakes: number }
} {
    let requests = 0
    let handshakes = 0
    return {
        ctx: {
            ...ctx,
            fetch: (input, init) => {
                requests++
                return ctx.fetch(input, init)
            },
            tls: {
                peer: (host, port) => {
                    handshakes++
                    return ctx.tls.peer(host, port)
                },
            },
        },
        count: () => ({ requests, tlsHandshakes: handshakes }),
    }
}

export async function homepageOf(ctx: Ctx, app: App): Promise<string | null> {
    const raw = await ctx.readFile(join(app.path, 'package.json'))
    if (raw !== null)
        try {
            const homepage = (JSON.parse(raw) as { homepage?: unknown })
                .homepage
            if (typeof homepage === 'string' && /^https?:\/\//.test(homepage))
                return new URL(homepage).origin
        } catch {
            // fall through to the remote
        }
    if (app.remote && /github/.test(app.remote)) {
        const homepage = await remoteHomepage(ctx, app.remote)
        if (homepage && /^https?:\/\//.test(homepage))
            return new URL(homepage).origin
    }
    return null
}

export function configFromFlags(
    urls: string[],
    flags: ProdFlags,
): Partial<ProdApp> {
    const config: Partial<ProdApp> = { urls }
    if (flags.paths.length > 0) config.paths = flags.paths
    if (flags.expect) config.expect = flags.expect
    if (flags.versionPath || flags.versionKey || flags.compare) {
        if (!flags.versionPath || !flags.versionKey)
            throw new UsageError('--version-path and --version-key go together')
        const compare = flags.compare ?? 'package'
        if (!COMPARES.includes(compare as Compare))
            throw new UsageError(`--compare is one of ${COMPARES.join(', ')}`)
        config.version = {
            path: flags.versionPath,
            key: flags.versionKey,
            compare: compare as Compare,
        }
    }
    return config
}

export function writeGlobal(
    configDir: string,
    file: string,
    before: string | null,
    app: string,
    config: Partial<ProdApp> | null,
): void {
    const next =
        config ?
            withProdBlock(before, app, config)
        :   `${withoutProdBlock(before ?? '', app).replace(/\n*$/, '')}\n`
    const table = parseToml(file, next)
    if (table.prod !== undefined) parseProdGlobal(file, table.prod)
    mkdirSync(configDir, { recursive: true })
    writeFileSync(file, next)
}

export async function listProd(ctx: Ctx, configDir: string) {
    const { prod } = await loadProdGlobal(ctx, configDir)
    return Object.entries(prod?.apps ?? {}).map(([app, config]) => ({
        app,
        ...config,
    }))
}

export async function checkProd(
    base: Ctx,
    app: App,
    configDir: string,
): Promise<CheckReport> {
    const { ctx, count } = counting({ ...base, configDir })
    const config = await loadProdConfig(ctx, app, configDir)
    if (!config)
        throw new UsageError(
            `${app.id} has no [prod.${app.id}] table: \`maintain prod add ${app.id} <url>\``,
        )
    let tier = app.tier
    try {
        tier = (await resolvePolicy(ctx, app, configDir)).tier
    } catch (error) {
        if (!(error instanceof ConfigError)) throw error
    }
    const checks: CheckLine[] = []
    for (const check of PROD_CHECKS) {
        let findings: RawFinding[] = []
        let note: string | null = null
        let skipped = false
        if (check.id === 'prod/version' && !config.version) {
            skipped = true
            note = 'no version set'
        } else
            try {
                findings = await check.run({ app, ctx, config, tier })
            } catch (error) {
                note = error instanceof Error ? error.message : String(error)
            }
        checks.push({
            id: check.id,
            ok: findings.length === 0 && note === null,
            skipped,
            findings: findings.map((f) => ({
                severity: f.severity,
                title: f.title,
            })),
            note,
        })
    }
    return { app: app.id, ...count(), checks }
}

export function reportText(report: CheckReport): string {
    const lines = [`${report.app}`]
    for (const c of report.checks) {
        const mark =
            c.skipped ? '-'
            : c.ok ? 'ok'
            : 'FAIL'
        lines.push(
            `  ${mark.padEnd(4)} ${c.id}${c.note ? `  (${c.note})` : ''}`,
        )
        for (const f of c.findings)
            lines.push(`         ${f.severity}: ${f.title}`)
    }
    lines.push(
        `  ${report.requests} requests, ${report.tlsHandshakes} certificate checks`,
    )
    return lines.join('\n')
}
