import type { Detector } from '../../core/detector.ts'
import type { RawFinding } from '../../core/finding.ts'
import type { Json, Fix } from '../../core/types.ts'
import {
    basename,
    isAllowed,
    run,
    securityConfig,
    trackedFiles,
} from './common.ts'
import { loadFeeds, rank } from './ranking.ts'

const LOCKFILES = new Set([
    'bun.lock',
    'package-lock.json',
    'pnpm-lock.yaml',
    'go.mod',
    'Cargo.lock',
    'uv.lock',
    'requirements.txt',
])

type OsvVuln = {
    id: string
    aliases?: string[]
    summary?: string
    severity?: { type: string; score: string }[]
    affected?: {
        package?: { name?: string }
        ranges?: { events?: { fixed?: string }[] }[]
    }[]
}

type OsvPackage = {
    package: { name: string; version: string; ecosystem: string }
    dependency_groups?: string[]
    groups?: { ids: string[]; max_severity?: string }[]
    vulnerabilities?: OsvVuln[]
}

type OsvOutput = {
    results?: { source: { path: string }; packages?: OsvPackage[] }[]
}

type Advisory = {
    id: string
    aliases: string[]
    summary: string
    cvss: number | null
    vector: string | null
    installed: string
    fixed: string | null
}

function numbers(version: string): number[] {
    return (version.match(/\d+/g) ?? []).map(Number)
}

export function compareVersions(a: string, b: string): number {
    const [x, y] = [numbers(a), numbers(b)]
    for (let i = 0; i < Math.max(x.length, y.length); i++) {
        const diff = (x[i] ?? 0) - (y[i] ?? 0)
        if (diff !== 0) return diff
    }
    return 0
}

function fixedVersion(vuln: OsvVuln, name: string, installed: string) {
    const fixes = (vuln.affected ?? [])
        .filter((a) => a.package?.name?.toLowerCase() === name.toLowerCase())
        .flatMap((a) => a.ranges ?? [])
        .flatMap((range) => range.events ?? [])
        .map((event) => event.fixed)
        .filter(
            (fixed): fixed is string =>
                fixed !== undefined && compareVersions(fixed, installed) > 0,
        )
    return fixes.toSorted(compareVersions)[0] ?? null
}

function fixKind(advisories: Advisory[]): Fix {
    const fixes = advisories
        .map((a) => [a.installed, a.fixed] as const)
        .filter((pair): pair is readonly [string, string] => pair[1] !== null)
    if (fixes.length === 0) return 'manual'
    const sameMajor = fixes.every(
        ([installed, fixed]) => numbers(installed)[0] === numbers(fixed)[0],
    )
    return sameMajor ? 'deterministic' : 'agent'
}

export function parseOsv(
    text: string,
    root: string,
): Map<string, OsvPackage[]> {
    let output: OsvOutput
    try {
        output = JSON.parse(text) as OsvOutput
    } catch {
        throw new Error('osv-scanner did not print JSON')
    }
    const byLockfile = new Map<string, OsvPackage[]>()
    const prefix = root.endsWith('/') ? root : `${root}/`
    for (const result of output.results ?? []) {
        const path =
            result.source.path.startsWith(prefix) ?
                result.source.path.slice(prefix.length)
            :   result.source.path
        byLockfile.set(path, [
            ...(byLockfile.get(path) ?? []),
            ...(result.packages ?? []),
        ])
    }
    return byLockfile
}

export const vuln: Detector = {
    id: 'security/vuln',
    watcher: 'security',
    title: 'Locked dependencies have no known vulnerabilities',
    applies: () => true,
    async run(app, ctx) {
        const config = await securityConfig(ctx, app)
        const lockfiles = (await trackedFiles(ctx, app)).filter(
            (path) =>
                LOCKFILES.has(basename(path))
                && !path.split('/').includes('node_modules')
                && !isAllowed(path, config.allow),
        )
        if (lockfiles.length === 0) return []

        const scanned = await run(
            ctx,
            'osv-scanner',
            [
                'scan',
                'source',
                '--format',
                'json',
                ...lockfiles.flatMap((path) => ['-L', path]),
            ],
            app.path,
        )
        if (scanned.code !== 0 && scanned.code !== 1)
            throw new Error(
                `osv-scanner failed (exit ${scanned.code}): ${scanned.stderr.trim().slice(-300)}`,
            )
        const byLockfile = parseOsv(scanned.stdout, app.path)

        const cves = [...byLockfile.values()]
            .flat()
            .flatMap((pkg) => pkg.vulnerabilities ?? [])
            .flatMap((v) => [v.id, ...(v.aliases ?? [])])
            .filter((id) => id.startsWith('CVE-'))
        const feeds = await loadFeeds(ctx, cves)

        const findings: RawFinding[] = []
        for (const [lockfile, packages] of byLockfile) {
            const grouped = new Map<string, OsvPackage[]>()
            for (const pkg of packages) {
                if ((pkg.vulnerabilities ?? []).length === 0) continue
                const key = `${pkg.package.ecosystem}|${pkg.package.name}`
                grouped.set(key, [...(grouped.get(key) ?? []), pkg])
            }
            for (const entries of grouped.values()) {
                const { name, ecosystem } = (entries[0] as OsvPackage).package
                const advisories: Advisory[] = []
                for (const pkg of entries) {
                    const scores = new Map<string, number>()
                    for (const group of pkg.groups ?? [])
                        for (const id of group.ids)
                            if (group.max_severity)
                                scores.set(id, Number(group.max_severity))
                    for (const v of pkg.vulnerabilities ?? []) {
                        const vector =
                            v.severity?.find((s) => s.type.startsWith('CVSS'))
                                ?.score ?? null
                        advisories.push({
                            id: v.id,
                            aliases: [...(v.aliases ?? [])].toSorted(),
                            summary: v.summary ?? '',
                            cvss: scores.get(v.id) ?? null,
                            vector,
                            installed: pkg.package.version,
                            fixed: fixedVersion(v, name, pkg.package.version),
                        })
                    }
                }
                advisories.sort(
                    (a, b) =>
                        a.id.localeCompare(b.id)
                        || a.installed.localeCompare(b.installed),
                )
                const ranking = rank({
                    scores: advisories.map((a) => a.cvss),
                    cves: advisories.flatMap((a) =>
                        [a.id, ...a.aliases].filter((id) =>
                            id.startsWith('CVE-'),
                        ),
                    ),
                    dev: entries.every((p) =>
                        (p.dependency_groups ?? []).includes('dev'),
                    ),
                    feeds,
                })
                const versions = [
                    ...new Set(entries.map((p) => p.package.version)),
                ].toSorted()
                findings.push({
                    kind: 'vuln',
                    subject: `${ecosystem}:${name}@${lockfile}`,
                    severity: ranking.severity,
                    title: `${name} ${versions.join(', ')} has ${advisories.length} known ${advisories.length === 1 ? 'vulnerability' : 'vulnerabilities'}`,
                    detail: `${lockfile} locks ${name} at ${versions.join(', ')}; ${advisories.map((a) => a.id).join(', ')}.`,
                    evidence: {
                        lockfile,
                        ecosystem,
                        package: name,
                        installed: versions,
                        severityRules: ranking.rules,
                        advisories,
                    } as unknown as Json,
                    fix: fixKind(advisories),
                })
            }
        }
        return findings
    },
}
