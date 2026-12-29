import type { Json } from '../../core/types.ts'
import type { Ctx } from '../../core/ctx.ts'
import type { Detector, Known } from '../../core/detector.ts'
import type { RawFinding } from '../../core/finding.ts'
import type { App } from '../../core/registry.ts'
import type { Recipe } from '../../core/recipe.ts'
import { resolveDepsConfig } from '../../core/policy.ts'
import { isCooledDown, waitingNote } from './cooldown.ts'
import { collectGo } from './ecosystems/go.ts'
import { collectNpm } from './ecosystems/npm.ts'
import { collectPython } from './ecosystems/python.ts'
import { collectRust } from './ecosystems/rust.ts'
import type { Collector, Entry, Manifest, Pkg, Release } from './types.ts'
import { dirOf, nearestFile, repoFiles } from './files.ts'
import { refreshingNixHash } from './nix-hash.ts'
import { newerWords, titles } from '../titles.ts'
import { robotMoves } from '../ci/bot-pr-gates.ts'
import { githubRepo } from '../ci/gh.ts'
import { baseName, LOCKFILES } from '../ci/bot-pr-versions.ts'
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
        { name: string; version: string; released: string }[]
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
            })
        }
    }
    return out
}

const byName = <T extends { name: string }>(a: T, b: T): number =>
    a.name < b.name ? -1
    : a.name > b.name ? 1
    : 0

type Part = {
    manifest: Manifest
    all: Classified['entries']['patch']
    entries: Classified['entries']['patch']
    coverage: Map<string, string | null>
    waiting: Classified['waiting']['patch']
}

function partOf(
    manifest: Manifest,
    classified: Classified,
    classes: UpdateClass[],
    known: Known | undefined,
): Part {
    const all = classes
        .flatMap((cls) => classified.entries[cls])
        .toSorted(byName)
    const coverage = new Map(
        all.map((entry) => [
            entry.name,
            known?.vulnerable(entry.name, entry.current) ?? null,
        ]),
    )
    return {
        manifest,
        all,
        entries: all.filter((entry) => !coverage.get(entry.name)),
        coverage,
        waiting: classes
            .flatMap((cls) => classified.waiting[cls])
            .toSorted(byName),
    }
}

function mergedRecipe(parts: Part[]): Recipe {
    const recipes = parts.map((part) => part.manifest.recipe(part.entries))
    const writes = recipes.flatMap((recipe) => recipe.writes ?? [])
    return {
        ...(writes.length > 0 ? { writes } : {}),
        commands: recipes.flatMap((recipe) => recipe.commands),
        allowedPaths: [
            ...new Set(recipes.flatMap((recipe) => recipe.allowedPaths)),
        ],
        network: recipes.some((recipe) => recipe.network),
        ...eachOf(parts),
    }
}

function eachOf(parts: Part[]): Pick<Recipe, 'each'> {
    const alone = parts.flatMap((part) =>
        part.entries.map((entry) => part.manifest.recipe([entry])),
    )
    return alone.length > 1 && !alone.some((recipe) => recipe.writes?.length) ?
            { each: alone.map((recipe) => recipe.commands) }
        :   {}
}

function updateTitle(
    entries: { name: string; target: string }[],
    major: boolean,
): string {
    const names = new Set(entries.map(({ name }) => name))
    const [first] = entries
    return (
        !major ? titles.updates(names.size)
        : names.size === 1 && first ?
            titles.newVersion(first.name, first.target)
        :   titles.newVersions(names.size)
    )
}

// What an update is called once some of what it was to move stayed where it was.
export function movedWords(
    evidence: Json,
    moved: ReadonlySet<string>,
): { what: string; why: string } | null {
    const { packages = [], class: cls } = evidence as {
        packages?: { name: string; target: string; coveredBy: string | null }[]
        class?: string
    }
    const meant = packages.filter(({ coveredBy }) => !coveredBy)
    const went = meant.filter(({ name }) => moved.has(name))
    if (went.length === 0 || went.length === meant.length) return null
    const major = cls === 'major'
    return {
        what: updateTitle(went, major),
        why: newerWords[major ? 'major' : 'small']([
            ...new Set(went.map(({ name }) => name)),
        ]),
    }
}

function updateFinding(
    subject: string,
    cls: UpdateClass,
    parts: Part[],
): RawFinding | null {
    const used = parts.filter((part) => part.entries.length > 0)
    if (used.length === 0) return null
    const entries = used.flatMap((part) => part.entries)
    const names = [...new Set(entries.map((entry) => entry.name))]
    const covered = parts.reduce(
        (n, part) => n + part.all.length - part.entries.length,
        0,
    )
    const major = cls === 'major'
    const detail = [
        newerWords[major ? 'major' : 'small'](names),
        covered > 0 ?
            `${covered} more ${covered === 1 ? 'is' : 'are'} handled with the security holes.`
        :   null,
    ]
    return {
        kind: 'outdated',
        subject,
        severity: major ? 'low' : 'info',
        title: updateTitle(entries, major),
        detail: detail.filter(Boolean).join(' '),
        evidence: {
            manifest: parts.map((part) => part.manifest.path).join(', '),
            ecosystem: [
                ...new Set(parts.map((part) => part.manifest.ecosystem)),
            ].join(', '),
            class: cls,
            packages: parts.flatMap((part) =>
                part.all.map((entry) => ({
                    name: entry.name,
                    manifest: part.manifest.path,
                    group: entry.group,
                    current: entry.current,
                    wanted: entry.wanted,
                    latest: entry.latest,
                    target: entry.target,
                    targetReleased:
                        entry.release.releasedAt?.slice(0, 10) ?? null,
                    coveredBy: part.coverage.get(entry.name) ?? null,
                })),
            ),
            waiting: parts.flatMap((part) => part.waiting),
        },
        ...(major && used.some((part) => part.manifest.ecosystem !== 'npm') ?
            { fix: 'agent' as const }
        :   { fix: 'deterministic' as const, recipe: mergedRecipe(used) }),
    }
}

type Taken = (name: string, cls: UpdateClass, manifest: string) => boolean

// A lockfile counts for a folder's neighbours only when no manifest under it moved too.
function movesIn(
    moved: string[],
    manifest: string,
    files: Set<string>,
): boolean {
    const locks = moved.filter((file) => LOCKFILES.has(baseName(file)))
    const named = moved.filter((file) => !locks.includes(file)).map(dirOf)
    const alone = locks
        .map(dirOf)
        .filter(
            (lock) =>
                !named.some(
                    (dir) =>
                        dir === lock
                        || lock === ''
                        || dir.startsWith(`${lock}/`),
                ),
        )
    const dir = dirOf(manifest)
    const shared = nearestFile(files, dir, [...LOCKFILES])
    return (
        named.includes(dir)
        || (shared !== null && alone.includes(dirOf(shared)))
    )
}

// What a robot already offers to move is left to it: the same change is asked once.
async function takenByRobots(
    app: App,
    ctx: Ctx,
    files: string[],
): Promise<Taken> {
    try {
        if (!(await githubRepo(app, ctx))) return () => false
        const moves = await robotMoves(ctx, app)
        const tracked = new Set(files)
        return (name, cls, manifest) =>
            moves.some(
                (move) =>
                    move.name === name
                    && (move.class === 'major') === (cls === 'major')
                    && movesIn(move.files ?? [], manifest, tracked),
            )
    } catch (error) {
        ctx.log('warn', `${app.id}: ${(error as Error).message.slice(0, 200)}`)
        return () => false
    }
}

export async function outdatedFindings(
    manifests: Manifest[],
    ctx: Ctx,
    minReleaseAgeDays: number,
    known?: Known,
    taken: Taken = () => false,
): Promise<RawFinding[]> {
    const now = ctx.now()
    const small: Part[] = []
    const big: RawFinding[] = []
    let minor = false
    for (const manifest of manifests) {
        const classified = classify(manifest.packages, now, minReleaseAgeDays)
        for (const cls of CLASSES)
            classified.entries[cls] = classified.entries[cls].filter(
                ({ name }) => !taken(name, cls, manifest.path),
            )
        for (const item of CLASSES.flatMap((cls) => classified.waiting[cls]))
            ctx.log(
                'info',
                `${manifest.path}: ${item.name} ${item.version} ${waitingNote(item.released, now)}`,
            )
        const part = partOf(manifest, classified, ['patch', 'minor'], known)
        if (part.all.length > 0) small.push(part)
        minor ||= classified.entries.minor.length > 0
        const major = updateFinding(`${manifest.path}:major`, 'major', [
            partOf(manifest, classified, ['major'], known),
        ])
        if (major) big.push(major)
    }
    // Small updates of every manifest make one change, so the subject names no file.
    const updates = updateFinding('small', minor ? 'minor' : 'patch', small)
    return [...(updates ? [updates] : []), ...big]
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
                await takenByRobots(app, ctx, files),
            ),
        )
    },
}
