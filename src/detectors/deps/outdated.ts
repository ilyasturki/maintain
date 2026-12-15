import type { Ctx } from '../../core/ctx.ts'
import type { Detector, Known } from '../../core/detector.ts'
import type { RawFinding } from '../../core/finding.ts'
import { resolveDepsConfig } from '../../core/policy.ts'
import { isCooledDown, waitingNote } from './cooldown.ts'
import { collectGo } from './ecosystems/go.ts'
import { collectNpm } from './ecosystems/npm.ts'
import { collectPython } from './ecosystems/python.ts'
import { collectRust } from './ecosystems/rust.ts'
import type { Collector, Entry, Manifest, Pkg, Release } from './types.ts'
import { repoFiles } from './files.ts'
import { refreshingNixHash } from './nix-hash.ts'
import {
    compareVersions,
    parseVersion,
    satisfiesNpm,
    type UpdateClass,
    updateClass,
} from './version.ts'

const CLASSES: UpdateClass[] = ['patch', 'minor', 'major']

function newest(releases: Release[]): Release | null {
    let best: Release | null = null
    for (const release of releases)
        if (!best || compareVersions(release.version, best.version) > 0)
            best = release
    return best
}

type Classified = {
    entries: Record<
        UpdateClass,
        (Entry & { release: Release; wanted: string; latest: string })[]
    >
    waiting: Record<
        UpdateClass,
        { name: string; version: string; released: string; note: string }[]
    >
}

export function classify(
    packages: Pkg[],
    now: Date,
    minReleaseAgeDays: number,
): Classified {
    const out: Classified = {
        entries: { patch: [], minor: [], major: [] },
        waiting: { patch: [], minor: [], major: [] },
    }
    for (const pkg of packages) {
        if (!parseVersion(pkg.current)) continue
        const newer = pkg.releases.filter(
            (release) =>
                parseVersion(release.version)
                && compareVersions(release.version, pkg.current) > 0,
        )
        const inRange = (version: string): boolean =>
            pkg.inRange ? pkg.inRange(version)
            : pkg.range !== null ? satisfiesNpm(version, pkg.range)
            : false
        const cooled = newer.filter((release) =>
            isCooledDown(release.releasedAt, now, minReleaseAgeDays),
        )
        const wantedRelease = newest(cooled.filter((r) => inRange(r.version)))
        const best: Partial<Record<UpdateClass, Release>> = {}
        const bestNonMajor = newest(
            cooled.filter(
                (r) => updateClass(pkg.current, r.version) !== 'major',
            ),
        )
        const bestMajor = newest(
            cooled.filter(
                (r) => updateClass(pkg.current, r.version) === 'major',
            ),
        )
        if (bestNonMajor)
            best[updateClass(pkg.current, bestNonMajor.version)] = bestNonMajor
        if (bestMajor) best.major = bestMajor
        for (const cls of CLASSES) {
            const release = best[cls]
            if (!release) continue
            out.entries[cls].push({
                name: pkg.name,
                group: pkg.group,
                range: pkg.range,
                current: pkg.current,
                target: release.version,
                inRange: inRange(release.version),
                release,
                wanted: wantedRelease?.version ?? pkg.current,
                latest: pkg.latest,
            })
        }
        const young = newer.filter((r) => !cooled.includes(r) && r.releasedAt)
        const youngNonMajor = newest(
            young.filter(
                (r) => updateClass(pkg.current, r.version) !== 'major',
            ),
        )
        const youngMajor = newest(
            young.filter(
                (r) => updateClass(pkg.current, r.version) === 'major',
            ),
        )
        for (const release of [youngNonMajor, youngMajor]) {
            if (!release?.releasedAt) continue
            const cls = updateClass(pkg.current, release.version)
            const taken = best[cls]
            if (taken && compareVersions(taken.version, release.version) > 0)
                continue
            out.waiting[cls].push({
                name: pkg.name,
                version: release.version,
                released: release.releasedAt.slice(0, 10),
                note: waitingNote(release.releasedAt, now),
            })
        }
    }
    return out
}

const byName = <T extends { name: string }>(a: T, b: T): number =>
    a.name < b.name ? -1
    : a.name > b.name ? 1
    : 0

export async function outdatedFindings(
    manifests: Manifest[],
    ctx: Ctx,
    minReleaseAgeDays: number,
    known?: Known,
): Promise<RawFinding[]> {
    const now = ctx.now()
    const findings: RawFinding[] = []
    for (const manifest of manifests) {
        const classified = classify(manifest.packages, now, minReleaseAgeDays)
        for (const cls of CLASSES) {
            const all = classified.entries[cls].toSorted(byName)
            const coverage = new Map(
                all.map((entry) => [
                    entry.name,
                    known?.vulnerable(entry.name, entry.current) ?? null,
                ]),
            )
            const entries = all.filter((entry) => !coverage.get(entry.name))
            const waiting = classified.waiting[cls].toSorted(byName)
            for (const item of waiting)
                ctx.log(
                    'info',
                    `${manifest.path}: ${item.name} ${item.version} ${item.note}`,
                )
            if (entries.length === 0) continue
            const covered = all.length - entries.length
            const count = all.length
            const names = all.map((entry) => entry.name)
            findings.push({
                kind: 'outdated',
                subject: `${manifest.path}:${cls}`,
                severity: cls === 'major' ? 'low' : 'info',
                title: `${count} ${manifest.ecosystem} ${count === 1 ? 'package has' : 'packages have'} a ${cls} update in ${manifest.path}`,
                detail: `${manifest.path}: ${names.slice(0, 8).join(', ')}${count > 8 ? ` and ${count - 8} more` : ''} can move to a newer ${cls} release.${covered > 0 ? ` ${covered} of them ${covered === 1 ? 'is' : 'are'} already part of a vulnerability finding, so this fix does not touch ${covered === 1 ? 'it' : 'them'}.` : ''}`,
                evidence: {
                    manifest: manifest.path,
                    ecosystem: manifest.ecosystem,
                    class: cls,
                    packages: all.map((entry) => ({
                        name: entry.name,
                        group: entry.group,
                        current: entry.current,
                        wanted: entry.wanted,
                        latest: entry.latest,
                        target: entry.target,
                        targetReleased:
                            entry.release.releasedAt?.slice(0, 10) ?? null,
                        coveredBy: coverage.get(entry.name) ?? null,
                    })),
                    waiting,
                },
                ...(cls === 'major' && manifest.ecosystem !== 'npm' ?
                    { fix: 'agent' as const }
                :   {
                        fix: 'deterministic' as const,
                        recipe: manifest.recipe(entries),
                    }),
            })
        }
    }
    return findings
}

const COLLECTORS: { stack: string; collect: Collector }[] = [
    { stack: 'npm', collect: collectNpm },
    { stack: 'go', collect: collectGo },
    { stack: 'rust', collect: collectRust },
    { stack: 'python', collect: collectPython },
]

export const outdated: Detector = {
    id: 'deps/outdated',
    watcher: 'deps',
    title: 'Dependencies are up to date',
    applies: (app) =>
        app.stacks.some((stack) =>
            ['bun', 'node', 'go', 'rust', 'python'].includes(stack),
        ),
    async run(app, ctx, known) {
        const config = await resolveDepsConfig(ctx, app)
        const files = await repoFiles(ctx, app)
        const manifests: Manifest[] = []
        for (const { collect } of COLLECTORS)
            manifests.push(...(await collect(app, ctx, files)))
        return refreshingNixHash(
            ctx,
            app,
            files,
            await outdatedFindings(
                manifests,
                ctx,
                config.minReleaseAgeDays,
                known,
            ),
        )
    },
}
