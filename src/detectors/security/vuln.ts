import { isPackageName, isVersion } from '../../core/names.ts'
import { join, normalize } from 'node:path'
import type { Ctx } from '../../core/ctx.ts'
import type { Detector } from '../../core/detector.ts'
import type { RawFinding } from '../../core/finding.ts'
import type { Recipe } from '../../core/recipe.ts'
import { compareVersions } from '../../core/semver.ts'
import type { App } from '../../core/registry.ts'
import type { Json, Severity } from '../../core/types.ts'
import { dirOf, inRepo } from '../deps/files.ts'
import {
    nixHashFiles,
    nixHashScript,
    withHashScript,
    withNixHash,
} from '../deps/nix-hash.ts'
import { updateClass, type UpdateClass } from '../deps/version.ts'
import {
    basename,
    isAllowed,
    run,
    securityConfig,
    trackedFiles,
} from './common.ts'
import {
    allows,
    cargoManifests,
    parseBun,
    parseCargoLock,
    parseGoMod,
    parseNpmLock,
    parsePnpmLock,
    parseRequirements,
    parseUvLock,
    reachability,
    type Graph,
    type Manager,
    type Reach,
} from './graph.ts'
import { loadFeeds, rankAdvisory, worst, type Feeds } from './ranking.ts'
import { titles } from '../titles.ts'

const LOCKFILES = new Set([
    'bun.lock',
    'package-lock.json',
    'pnpm-lock.yaml',
    'go.mod',
    'Cargo.lock',
    'uv.lock',
    'requirements.txt',
])

const REQUIREMENTS = 'requirements.txt'

const OSV_ARGS = [
    'scan',
    'source',
    '--no-call-analysis=all',
    '--format',
    'json',
]

const SCAN_COPY = `copy=$(mktemp -d) || exit 2
trap 'find "$copy" -delete' EXIT
cat > "$copy/${REQUIREMENTS}"
if [ -n "$1" ]; then printf '%s' "$1" > "$copy/osv-scanner.toml"; fi
shift
osv-scanner "$@" -L ":$copy/${REQUIREMENTS}"`

type OsvVuln = {
    id: string
    aliases?: string[]
    summary?: string
    details?: string
    database_specific?: { informational?: string }
    severity?: { type: string; score: string }[]
    affected?: {
        package?: { name?: string }
        ranges?: { events?: { fixed?: string }[] }[]
        ecosystem_specific?: {
            os?: string[]
            affects?: { os?: string[] }
        }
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
    fixed: string | null
    notice: boolean
    platform: string | null
    severity: Severity
    rules: string[]
    decidedBy: string
}

type PackageRow = {
    name: string
    ecosystem: string
    installed: string
    direct: boolean | null
    via: string | null
    path: string[]
    scope: 'production' | 'development' | 'unknown'
    severity: Severity
    severityRule: string
    rules: string[]
    advisories: Advisory[]
    notice: boolean
    update: { to: string; class: UpdateClass } | null
    notFixableByUpdate: Advisory[]
    why: string | null
}

const ORDER = ['critical', 'high', 'medium', 'low', 'info']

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

const WINDOWS_ONLY =
    /(?<!non-)\b(on windows|windows[- ]only|windows (systems?|platforms?|hosts?)|win32)\b/i
const OTHER_PLATFORMS = /\b(linux|unix|posix|macos|darwin|all platforms)\b/i

export function limitedPlatform(vuln: OsvVuln): string | null {
    const listed = (vuln.affected ?? []).flatMap((a) => [
        ...(a.ecosystem_specific?.os ?? []),
        ...(a.ecosystem_specific?.affects?.os ?? []),
    ])
    if (listed.length > 0 && !listed.some((os) => /linux|unix/i.test(os)))
        return [...new Set(listed.map((os) => os.toLowerCase()))]
            .toSorted()
            .join(' and ')
    const text = `${vuln.summary ?? ''}\n${(vuln.details ?? '').slice(0, 400)}`
    const headline = (vuln.summary ?? '').replaceAll(/\([^)]*\)/g, '')
    if (WINDOWS_ONLY.test(headline) && !OTHER_PLATFORMS.test(text))
        return 'windows'
    return null
}

export function isNotice(vuln: OsvVuln, cvss: number | null): boolean {
    if (vuln.database_specific?.informational) return true
    return (
        vuln.id.startsWith('RUSTSEC')
        && cvss === null
        && /\bunmaintained\b/i.test(vuln.summary ?? '')
    )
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

// osv-scanner opens any file of the computer that a requirements.txt includes, and sends its words out as names.
export async function ownRequirements(
    ctx: Ctx,
    app: App,
    file: string,
    tracked: string[],
    seen = new Set<string>(),
): Promise<string[]> {
    if (seen.has(file) || !tracked.includes(file)) return []
    seen.add(file)
    const text = (await ctx.readFile(join(app.path, file))) ?? ''
    const kept: string[] = []
    for (const raw of text.split('\n')) {
        const line = raw.trim().replace(/\\$/, '')
        const other = /^(?:-r|--requirement)[\s=]*(\S+)/.exec(line)?.[1]
        if (other)
            kept.push(
                ...(await ownRequirements(
                    ctx,
                    app,
                    normalize(inRepo(dirOf(file), other)),
                    tracked,
                    seen,
                )),
            )
        else if (/^[a-z0-9][\w.-]*\s*(\[[^\]]*\]\s*)?[=<>~!]=?/i.test(line))
            kept.push(line)
    }
    return kept
}

async function scanLockfiles(
    ctx: Ctx,
    app: App,
    lockfiles: string[],
    tracked: string[],
): Promise<Map<string, OsvPackage[]>> {
    const read = async (
        tool: string,
        args: string[],
        input?: string,
    ): Promise<Map<string, OsvPackage[]>> => {
        const scanned = await run(ctx, tool, args, app.path, { input })
        // Lockfiles can list only the app's own folders.
        if (
            scanned.code === 128
            && /No package sources found/i.test(scanned.stderr)
        )
            return new Map()
        if (scanned.code !== 0 && scanned.code !== 1)
            throw new Error(osvFailure(scanned.code ?? -1, scanned.stderr))
        return parseOsv(scanned.stdout, app.path)
    }
    const plain = lockfiles.filter((path) => basename(path) !== REQUIREMENTS)
    const found =
        plain.length > 0 ?
            await read('osv-scanner', [
                ...OSV_ARGS,
                ...plain.flatMap((path) => ['-L', `:${path}`]),
            ])
        :   new Map<string, OsvPackage[]>()
    if (plain.length === 0)
        await run(ctx, 'osv-scanner', ['--version'], app.path)
    for (const path of lockfiles) {
        if (plain.includes(path)) continue
        const lines = await ownRequirements(ctx, app, path, tracked)
        if (lines.length === 0) continue
        const ignored = await ctx.readFile(
            join(app.path, dirOf(path), 'osv-scanner.toml'),
        )
        const copy = await read(
            'sh',
            ['-c', SCAN_COPY, 'sh', ignored ?? '', ...OSV_ARGS],
            `${lines.join('\n')}\n`,
        )
        found.set(path, [...copy.values()].flat())
    }
    return found
}

async function readGraph(
    ctx: Ctx,
    app: App,
    lockfile: string,
    tracked: string[],
): Promise<Graph | null> {
    const text = await ctx.readFile(join(app.path, lockfile))
    if (text === null) return null
    try {
        switch (basename(lockfile)) {
            case 'bun.lock':
                return parseBun(text)
            case 'package-lock.json':
                return parseNpmLock(text)
            case 'pnpm-lock.yaml':
                return parsePnpmLock(text)
            case 'uv.lock':
                return parseUvLock(text)
            case 'go.mod':
                return parseGoMod(text)
            case 'requirements.txt':
                return parseRequirements(text)
            case 'Cargo.lock': {
                const dir = dirOf(lockfile)
                const texts: string[] = []
                for (const file of tracked)
                    if (
                        basename(file) === 'Cargo.toml'
                        && (dir === '' || file.startsWith(`${dir}/`))
                    )
                        texts.push(
                            (await ctx.readFile(join(app.path, file))) ?? '',
                        )
                return parseCargoLock(text, cargoManifests(texts))
            }
            default:
                return null
        }
    } catch (error) {
        ctx.log('warn', `${lockfile}: ${(error as Error).message}`)
        return null
    }
}

function plural(count: number, word: string): string {
    return `${count} ${word}${count === 1 ? '' : 's'}`
}

function sameMajor(a: string, b: string): boolean {
    return a.match(/\d+/)?.[0] === b.match(/\d+/)?.[0]
}

type Bump = { name: string; to: string; installed: string }

function oncePerName(list: Bump[]): Bump[] {
    const best = new Map<string, Bump>()
    for (const item of list) {
        if (
            !isPackageName(item.name)
            || !isVersion(item.to)
            || !isVersion(item.installed)
        )
            continue
        const seen = best.get(item.name)
        if (!seen || compareVersions(item.to, seen.to) > 0)
            best.set(item.name, item)
    }
    return [...best.values()]
}

export function updateCommand(
    manager: Manager,
    lockfile: string,
    directBumps: Bump[],
    indirectBumps: Bump[],
): string[][] {
    const direct = oncePerName(directBumps)
    const indirect = oncePerName(indirectBumps)
    const dir = dirOf(lockfile)
    const all = [...direct, ...indirect]
    if (all.length === 0) return []
    switch (manager) {
        case 'bun': {
            const specs = [
                ...direct.map((p) => `${p.name}@${p.to}`),
                ...indirect.map((p) => p.name),
            ]
            return [['bun', 'update', ...(dir ? ['--cwd', dir] : []), ...specs]]
        }
        case 'npm': {
            const prefix = dir ? ['--prefix', dir] : []
            return [
                ...(direct.length > 0 ?
                    [
                        [
                            'npm',
                            'install',
                            ...prefix,
                            ...direct.map((p) => `${p.name}@${p.to}`),
                        ],
                    ]
                :   []),
                ...(indirect.length > 0 ?
                    [
                        [
                            'npm',
                            'update',
                            ...prefix,
                            ...indirect.map((p) => p.name),
                        ],
                    ]
                :   []),
            ]
        }
        case 'pnpm': {
            const prefix = dir ? ['--dir', dir] : []
            return [
                ...(direct.length > 0 ?
                    [
                        [
                            'pnpm',
                            ...prefix,
                            'update',
                            ...direct.map((p) => `${p.name}@${p.to}`),
                        ],
                    ]
                :   []),
                ...(indirect.length > 0 ?
                    [
                        [
                            'pnpm',
                            ...prefix,
                            'update',
                            '--depth',
                            'Infinity',
                            ...indirect.map((p) => p.name),
                        ],
                    ]
                :   []),
            ]
        }
        case 'cargo':
            return all.map((p) => [
                'cargo',
                'update',
                '--manifest-path',
                inRepo(dir, 'Cargo.toml'),
                '-p',
                `${p.name}@${p.installed}`,
                '--precise',
                p.to,
            ])
        case 'go':
            return all.map((p) => [
                'go',
                ...(dir ? ['-C', dir] : []),
                'get',
                `${p.name}@v${p.to}`,
            ])
        case 'uv':
            return all.map((p) => [
                'uv',
                ...(dir ? ['--directory', dir] : []),
                'lock',
                '--upgrade-package',
                `${p.name}==${p.to}`,
            ])
        case 'pip':
            return []
    }
}

function allowedPaths(manager: Manager, lockfile: string): string[] {
    const dir = dirOf(lockfile)
    switch (manager) {
        case 'bun':
        case 'npm':
        case 'pnpm':
            return [
                lockfile,
                inRepo(dir, '**/package.json'),
                inRepo(dir, 'package.json'),
            ]
        case 'go':
            return [lockfile, inRepo(dir, 'go.sum')]
        default:
            return [lockfile]
    }
}

const pick = (list: PackageRow[]) =>
    list.map((row) => ({
        name: row.name,
        to: (row.update as { to: string }).to,
        installed: row.installed,
    }))

export function recipeFor(
    manager: Manager,
    lockfile: string,
    rows: PackageRow[],
    nixFiles: string[],
): { recipe: Recipe; class: UpdateClass } | null {
    const fixable = rows.filter((row) => row.update)
    if (fixable.length === 0) return null
    const commandsFor = (some: PackageRow[]): string[][] =>
        updateCommand(
            manager,
            lockfile,
            pick(some.filter((row) => row.direct)),
            pick(some.filter((row) => !row.direct)),
        )
    const commands = commandsFor(fixable)
    if (commands.length === 0) return null
    const classes: UpdateClass[] = fixable.map(
        (row) => (row.update as { class: UpdateClass }).class,
    )
    return {
        recipe: withNixHash(
            {
                commands,
                network: true,
                allowedPaths: allowedPaths(manager, lockfile),
                ...(fixable.length > 1 ?
                    { each: fixable.map((row) => commandsFor([row])) }
                :   {}),
            },
            nixFiles,
        ),
        class: classes.includes('minor') ? 'minor' : 'patch',
    }
}

function buildRow(
    pkg: OsvPackage[],
    reach: Reach,
    feeds: Feeds,
    graph: Graph | null,
): PackageRow {
    const first = pkg[0] as OsvPackage
    const { name, ecosystem, version } = first.package
    const groupsDev = pkg.every((p) =>
        (p.dependency_groups ?? []).includes('dev'),
    )
    const dev = graph ? !reach.runtime : groupsDev
    const advisories: Advisory[] = []
    const seen = new Set<string>()
    for (const entry of pkg) {
        const scores = new Map<string, number>()
        for (const group of entry.groups ?? [])
            for (const id of group.ids)
                if (group.max_severity)
                    scores.set(id, Number(group.max_severity))
        for (const v of entry.vulnerabilities ?? []) {
            if (seen.has(v.id)) continue
            seen.add(v.id)
            const cvss = scores.get(v.id) ?? null
            const aliases = [...(v.aliases ?? [])].toSorted()
            const notice = isNotice(v, cvss)
            const platform = limitedPlatform(v)
            const ranking = rankAdvisory({
                scores: [cvss],
                cves: [v.id, ...aliases].filter((id) => id.startsWith('CVE-')),
                summary: v.summary ?? '',
                notice,
                platform,
                dev,
                feeds,
            })
            advisories.push({
                id: v.id,
                aliases,
                summary: v.summary ?? '',
                cvss,
                vector:
                    v.severity?.find((s) => s.type.startsWith('CVSS'))?.score
                    ?? null,
                fixed: fixedVersion(v, name, version),
                notice,
                platform,
                severity: ranking.severity,
                rules: ranking.rules,
                decidedBy: ranking.decidedBy,
            })
        }
    }
    advisories.sort((a, b) => a.id.localeCompare(b.id))
    const top = advisories.toSorted(
        (a, b) => ORDER.indexOf(a.severity) - ORDER.indexOf(b.severity),
    )[0] as Advisory
    const real = advisories.filter((a) => !a.notice)
    return {
        name,
        ecosystem,
        installed: version,
        direct: reach.known ? reach.direct : null,
        via: reach.via,
        path: reach.path,
        scope:
            !graph && !groupsDev ? 'unknown'
            : dev ? 'development'
            : 'production',
        severity: worst(advisories.map((a) => a.severity)),
        severityRule: top.decidedBy,
        rules: top.rules,
        advisories,
        notice: real.length === 0,
        update: null,
        notFixableByUpdate: [],
        why: null,
    }
}

function planUpdate(
    row: PackageRow,
    manager: Manager,
    reach: Reach,
): PackageRow {
    const real = row.advisories.filter((a) => !a.notice)
    const fixable = real.filter(
        (a) => a.fixed !== null && sameMajor(row.installed, a.fixed),
    )
    const target = fixable
        .map((a) => a.fixed as string)
        .toSorted(compareVersions)
        .pop()
    if (!target || manager === 'pip')
        return {
            ...row,
            notFixableByUpdate: real,
            why:
                manager === 'pip' ? 'requirements.txt is edited by hand'
                : real.some((a) => a.fixed !== null) ?
                    'the fix is in another major version'
                :   'no release fixes it yet',
        }
    if (
        reach.direct === false
        && reach.ranges.some(
            (range) => !allows(manager, range, row.installed, target),
        )
    )
        return {
            ...row,
            notFixableByUpdate: real,
            why: `what depends on it${reach.via ? ` (through ${reach.via})` : ''} does not allow ${target}: needs a newer ${reach.via ?? 'parent'} or an override`,
        }
    const left = real.filter(
        (a) => a.fixed === null || compareVersions(a.fixed, target) > 0,
    )
    return {
        ...row,
        update: { to: target, class: updateClass(row.installed, target) },
        notFixableByUpdate: left,
        why:
            left.length > 0 ?
                `${left.length} ${left.length === 1 ? 'advisory stays' : 'advisories stay'} open after the update`
            :   null,
    }
}

const SCOPE_WORD = {
    production: 'used in production',
    development: 'development only',
    unknown: 'use unknown',
}

function titleFor(rows: PackageRow[]): string {
    const vulnerable = rows.filter((row) => !row.notice)
    return vulnerable.length === 0 ?
            titles.unmaintained(namesOf(rows))
        :   titles.vulnerable(namesOf(vulnerable))
}

function namesOf(rows: PackageRow[]): string[] {
    return [...new Set(rows.map((row) => row.name))]
}

function packagesJson(rows: PackageRow[]): Json {
    return rows.map((row) => ({
        name: row.name,
        installed: row.installed,
        severity: row.severity,
        rule: row.severityRule,
        rules: row.rules,
        direct: row.direct,
        via: row.via,
        path: row.path,
        scope: row.scope,
        notice: row.notice,
        fixedIn: row.update?.to ?? null,
        notFixableByUpdate: row.notFixableByUpdate.map((a) => a.id),
        why: row.why,
        advisories: row.advisories.map((a) => ({
            id: a.id,
            aliases: a.aliases,
            summary: a.summary,
            cvss: a.cvss,
            vector: a.vector,
            fixed: a.fixed,
            severity: a.severity,
            rule: a.decidedBy,
            notice: a.notice,
            platform: a.platform,
        })),
    })) as unknown as Json
}

function sortRows(rows: PackageRow[]): PackageRow[] {
    return rows.toSorted(
        (a, b) =>
            ORDER.indexOf(a.severity) - ORDER.indexOf(b.severity)
            || Number(a.scope === 'development')
                - Number(b.scope === 'development')
            || Number(b.direct === true) - Number(a.direct === true)
            || a.name.localeCompare(b.name)
            || a.installed.localeCompare(b.installed),
    )
}

const memberOf = (row: PackageRow): string => `${row.name} ${row.installed}`

export function groupFindings(
    lockfile: string,
    manager: Manager,
    rows: PackageRow[],
    nixFiles: string[],
    feeds: Feeds,
): RawFinding[] {
    const sorted = sortRows(rows)
    const stuck = sorted.filter(
        (row) =>
            !row.notice && row.notFixableByUpdate.some((a) => a.fixed !== null),
    )
    const together = sorted.filter((row) => row.update || !stuck.includes(row))
    const replaces = { kind: 'vuln', subjectSuffix: `@${lockfile}` }
    const apart = namesOf(stuck).map((name): RawFinding => {
        const own = stuck.filter((row) => row.name === name)
        return {
            kind: 'vuln-major',
            subject: `${name}@${lockfile}`,
            severity: worst(
                own.flatMap((row) =>
                    row.notFixableByUpdate.map((a) => a.severity),
                ),
            ),
            title: titles.vulnerableMajor([name]),
            detail: `Someone could use it against you, and closing it changes more than usual. ${lockfile}: a release fixes ${name}, but only through a major version bump or an override, which an update cannot do alone.`,
            evidence: {
                lockfile,
                packageManager: manager,
                reason: 'not fixable by an update',
                members: own.map(memberOf),
                packages: packagesJson(own),
            } as unknown as Json,
            fix: 'agent',
            replaces,
        }
    })
    if (together.length === 0) return apart
    const vulnerable = together.filter((row) => !row.notice)
    const severity = worst(together.map((row) => row.severity))
    const deciding = together[0] as PackageRow
    const built = recipeFor(manager, lockfile, together, nixFiles)
    const production = vulnerable.filter((row) => row.scope !== 'development')
    const worstRow = vulnerable[0] ?? deciding
    const detail =
        vulnerable.length === 0 ?
            `${lockfile} locks packages their authors no longer maintain. Nothing is exploitable today.`
        :   `${lockfile} locks ${plural(vulnerable.length, 'package')} with known security problems, ${production.length} of them reachable in production. The worst is ${worstRow.name} ${worstRow.installed}${worstRow.update ? `, fixed in ${worstRow.update.to}` : ''}.`
    const group: RawFinding = {
        kind: 'vuln',
        subject: lockfile,
        severity,
        title: titleFor(together),
        detail,
        evidence: {
            lockfile,
            packageManager: manager,
            severityRule: deciding.severityRule,
            severityRules: deciding.rules,
            ...(feeds.notes.length > 0 ? { notes: feeds.notes } : {}),
            ...(built ? { class: built.class } : {}),
            members: together.map(memberOf),
            packages: packagesJson(together),
            scopes: Object.fromEntries(
                Object.entries(SCOPE_WORD).map(([key, word]) => [
                    word,
                    together.filter((row) => row.scope === key).length,
                ]),
            ),
        } as unknown as Json,
        fix: built ? 'deterministic' : 'manual',
        ...(built ? { recipe: built.recipe } : {}),
        replaces,
    }
    return [group, ...apart]
}

export function vulnerableNames(raw: RawFinding): string {
    const members = (raw.evidence as { members?: string[] }).members ?? []
    const names = [...new Set(members.map((member) => member.split(' ')[0]))]
    return names.length > 0 ? names.join(', ') : 'the vulnerable packages'
}

const namesIn = (evidence: Json): string[] => [
    ...new Set(
        ((evidence as { members?: string[] }).members ?? []).map(
            (member) => member.split(' ')[0] as string,
        ),
    ),
]

// The packages of `before` that `after` no longer lists, in any version.
export function closedNames(before: Json, after: Json): string[] {
    const left = new Set(namesIn(after))
    return namesIn(before).filter((name) => !left.has(name))
}

const MANIFESTS = new Set([
    'package.json',
    'Cargo.toml',
    'pyproject.toml',
    'requirements.txt',
    'go.mod',
])

const JS_LOCKFILES = new Set([
    'bun.lock',
    'package-lock.json',
    'pnpm-lock.yaml',
])

const DECLARING = [
    'dependencies',
    'devDependencies',
    'optionalDependencies',
    'peerDependencies',
]

function declares(manifest: string): boolean {
    try {
        const pkg = JSON.parse(manifest) as Record<string, unknown>
        return DECLARING.some(
            (section) => Object.keys(pkg[section] ?? {}).length > 0,
        )
    } catch {
        return true
    }
}

// Whether there is anything a security check could say something about.
export async function hasPackages(ctx: Ctx, app: App): Promise<boolean> {
    const tracked = await trackedFiles(ctx, app)
    for (const path of tracked) {
        if (path.split('/').includes('node_modules')) continue
        const name = basename(path)
        if (name === 'Cargo.toml' || name === 'pyproject.toml') return true
        if (name !== 'package.json' && !LOCKFILES.has(name)) continue
        // A package manager's lockfile holds nothing its own manifest does not ask for.
        if (
            JS_LOCKFILES.has(name)
            && tracked.includes(normalize(inRepo(dirOf(path), 'package.json')))
        )
            continue
        const text = await ctx.readFile(join(app.path, path))
        if (text === null) continue
        if (name === 'package.json') {
            if (declares(text)) return true
        } else {
            const graph = await readGraph(ctx, app, path, tracked)
            if (!graph || graph.nodes.size > 0) return true
        }
    }
    return false
}

export const vuln: Detector = {
    id: 'security/vuln',
    watcher: 'security',
    title: 'Locked dependencies have no known vulnerabilities',
    applies: () => true,
    async run(app, ctx) {
        if (!(await hasPackages(ctx, app))) return []
        const config = await securityConfig(ctx, app)
        const tracked = await trackedFiles(ctx, app)
        const lockfiles: string[] = []
        for (const path of tracked)
            if (
                LOCKFILES.has(basename(path))
                && !path.split('/').includes('node_modules')
                && !isAllowed(path, config.allow)
                && (await ctx.readFile(join(app.path, path))) !== null
            )
                lockfiles.push(path)
        if (lockfiles.length === 0) {
            // So that a computer with no scanner is said even before there is a lockfile.
            if (tracked.some((path) => MANIFESTS.has(basename(path))))
                await run(ctx, 'osv-scanner', ['--version'], app.path)
            return []
        }

        const byLockfile = await scanLockfiles(ctx, app, lockfiles, tracked)

        const cves = [...byLockfile.values()]
            .flat()
            .flatMap((pkg) => pkg.vulnerabilities ?? [])
            .flatMap((v) => [v.id, ...(v.aliases ?? [])])
            .filter((id) => id.startsWith('CVE-'))
        const feeds = await loadFeeds(ctx, cves)
        const nixFiles = await nixHashFiles(ctx, app, tracked)
        const script =
            nixFiles.length > 0 ?
                await nixHashScript(ctx, app, tracked, nixFiles)
            :   null

        const findings: RawFinding[] = []
        for (const [lockfile, packages] of byLockfile) {
            const graph = await readGraph(ctx, app, lockfile, tracked)
            const reach = reachability(graph)
            const manager = graph?.manager ?? managerOf(lockfile)
            const entries = new Map<string, OsvPackage[]>()
            for (const pkg of packages) {
                if ((pkg.vulnerabilities ?? []).length === 0) continue
                const key = `${pkg.package.ecosystem}|${pkg.package.name}|${pkg.package.version}`
                entries.set(key, [...(entries.get(key) ?? []), pkg])
            }
            if (entries.size === 0) continue
            const rows = [...entries.values()].map((entry) => {
                const { name, version } = (entry[0] as OsvPackage).package
                const where = reach(name, version)
                return planUpdate(
                    buildRow(entry, where, feeds, graph),
                    manager,
                    where,
                )
            })
            findings.push(
                ...groupFindings(lockfile, manager, rows, nixFiles, feeds).map(
                    (finding) =>
                        finding.recipe ?
                            {
                                ...finding,
                                recipe: withHashScript(finding.recipe, script),
                            }
                        :   finding,
                ),
            )
        }
        return findings
    },
}

function managerOf(lockfile: string): Manager {
    switch (basename(lockfile)) {
        case 'bun.lock':
            return 'bun'
        case 'package-lock.json':
            return 'npm'
        case 'pnpm-lock.yaml':
            return 'pnpm'
        case 'Cargo.lock':
            return 'cargo'
        case 'go.mod':
            return 'go'
        case 'uv.lock':
            return 'uv'
        default:
            return 'pip'
    }
}

const CAUSE =
    /(cannot|could not|couldn't|unable|failed|refused|timeout|no such|error|dial|lookup|not reach)[^\n]*/i

export function osvFailure(code: number, stderr: string): string {
    const lines = stderr
        .split('\n')
        .map((line) => line.trim())
        .filter(Boolean)
    const cause =
        lines.findLast((line) => CAUSE.test(line))
        ?? lines.at(-1)
        ?? 'it printed nothing'
    return `${cause.slice(0, 300)} (osv-scanner exit ${code})`
}
