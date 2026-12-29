import { join } from 'node:path'
import type { Ctx } from '../../core/ctx.ts'
import { resolvePolicy } from '../../core/policy.ts'
import type { App } from '../../core/registry.ts'
import type { BotPrs, Policy } from '../../core/types.ts'
import {
    type GhPull,
    GhError,
    RED_CONCLUSIONS,
    byWorkflow,
    checksState,
    gh,
    ghJson,
    isBot,
    listPulls,
    listRuns,
} from './gh.ts'
import {
    type PackageChange,
    type UpdateClass,
    READABLE,
    baseName,
    compare,
    diffVersions,
    wentBack,
    isDependencyFile,
    readVersions,
    worst,
} from './bot-pr-versions.ts'

export const TRUSTED_BOTS = [
    'dependabot[bot]',
    'renovate[bot]',
    'github-actions[bot]',
]
const HOUR_MS = 3_600_000
const MAX_BOT_PULLS = 30

export type Gate = { name: string; ok: boolean; detail: string }

export type BotSettings = {
    authors: string[]
    minAgeHours: number
    allowed: BotPrs
}

export type Assessment = {
    pull: GhPull
    // `ask`: nothing but a new major version keeps it from going online alone.
    action: 'merge' | 'ask' | 'close' | 'none'
    class: UpdateClass | 'close' | null
    packages: PackageChange[]
    gates: Gate[]
    reason: string
    headRef: string
    mergeable: boolean | null
    replacedBy: number | null
    missingFile: string | null
    ageHours: number
    checks: Awaited<ReturnType<typeof checksState>>
    major: boolean
    files: { path: string; status: string; patch?: string }[]
}

type PullDetail = {
    state: string
    merged: boolean
    draft: boolean
    mergeable: boolean | null
    head: { sha: string; ref: string }
    base: { sha: string; ref: string }
}

type PullFile = {
    filename: string
    status: string
    patch?: string
    previous_filename?: string
}

type PullCommit = { author: { login: string } | null }

const RANK: Record<BotPrs, number> = { report: 0, propose: 1, merge: 2 }

export function allowedBy(policy: Policy): BotPrs {
    const byMode: BotPrs = policy.mode === 'auto' ? 'merge' : 'propose'
    const set = policy.botPrs ?? byMode
    return RANK[set] < RANK[byMode] ? set : byMode
}

export async function botSettings(
    ctx: Ctx,
    app: App,
    configDir: string | undefined = ctx.configDir,
): Promise<BotSettings> {
    const { policy } = await resolvePolicy(
        ctx,
        app,
        configDir ?? join(app.path, '.no-global'),
    )
    return {
        authors: [...TRUSTED_BOTS, ...policy.botAuthors],
        minAgeHours: policy.botPrMinAgeHours,
        allowed: allowedBy(policy),
    }
}

export function isRobot(pull: GhPull, settings: BotSettings): boolean {
    return isBot(pull) || (!pull.own && settings.authors.includes(pull.author))
}

export async function ghRaw(
    ctx: Ctx,
    repo: string,
    path: string,
    ref: string,
): Promise<string | null> {
    try {
        return await gh(ctx, [
            'api',
            '-H',
            'Accept: application/vnd.github.raw',
            `repos/${repo}/contents/${path}?ref=${encodeURIComponent(ref)}`,
        ])
    } catch (error) {
        if (
            error instanceof GhError
            && /HTTP 404|Not Found/i.test(error.message)
        )
            return null
        throw error
    }
}

const NIX_HASH_LINE =
    /^[+-]\s*(?:[A-Za-z]*[Hh]ash|sha256)\s*=\s*(?:lib\.fakeHash|"sha256-[^"]+")\s*;/

function onlyHashLines(patch: string | undefined): boolean {
    if (patch === undefined) return false
    const changed = patch
        .split('\n')
        .filter((line) => /^[+-]/.test(line) && !/^(\+\+\+|---)/.test(line))
    return (
        changed.length > 0 && changed.every((line) => NIX_HASH_LINE.test(line))
    )
}

function plural(count: number, one: string, many: string): string {
    return `${count} ${count === 1 ? one : many}`
}

export function summaryOf(assessment: {
    class: UpdateClass | 'close' | null
    packages: PackageChange[]
}): string {
    const count = assessment.packages.length
    const kind = assessment.class === 'close' ? 'dead' : assessment.class
    if (count === 0) return `${kind ?? 'unreadable'} update`
    return `${kind} update of ${plural(count, 'package', 'packages')}`
}

function pending(name: string, detail: string): Gate {
    return { name, ok: false, detail }
}

async function defaultBranchGate(ctx: Ctx, app: App): Promise<Gate> {
    const name = 'the default branch is green'
    try {
        const runs = (
            await listRuns(ctx, app.remote as string, app.defaultBranch)
        ).filter((run) => run.status === 'completed')
        const red = [...byWorkflow(runs).values()]
            .map((list) => list.at(-1))
            .filter(
                (run) => run && RED_CONCLUSIONS.includes(run.conclusion ?? ''),
            )
        return red.length > 0 ?
                pending(
                    name,
                    `${red[0]?.workflow} is red on ${app.defaultBranch}`,
                )
            :   { name, ok: true, detail: `${app.defaultBranch} CI is green` }
    } catch (error) {
        return pending(name, (error as Error).message)
    }
}

async function readChanges(
    ctx: Ctx,
    repo: string,
    files: PullFile[],
    baseSha: string,
    headSha: string,
): Promise<{
    packages: PackageChange[]
    unreadable: string[]
    back: ReturnType<typeof wentBack>
}> {
    const packages: PackageChange[] = []
    const unreadable: string[] = []
    const back: ReturnType<typeof wentBack> = []
    for (const file of files) {
        const name = baseName(file.filename)
        if (name.endsWith('.nix')) continue
        if (!isDependencyFile(file.filename)) continue
        if (!READABLE.has(name) && !name.startsWith('requirements')) {
            if (name === 'go.sum') continue
            unreadable.push(file.filename)
            continue
        }
        const before =
            file.status === 'added' ?
                ''
            :   await ghRaw(
                    ctx,
                    repo,
                    file.previous_filename ?? file.filename,
                    baseSha,
                )
        const after =
            file.status === 'removed' ?
                ''
            :   await ghRaw(ctx, repo, file.filename, headSha)
        const read = (text: string | null) =>
            text === null ? null
            : text === '' ? new Map<string, string[]>()
            : readVersions(file.filename, text)
        const left = read(before)
        const right = read(after)
        if (!left || !right) {
            unreadable.push(file.filename)
            continue
        }
        back.push(...wentBack(left, right))
        const isManifest =
            /^(package\.json|Cargo\.toml|go\.mod|pyproject\.toml)$/.test(name)
        for (const change of diffVersions(left, right, isManifest))
            packages.push({ ...change, files: [file.filename] })
    }
    const seen = new Map<string, PackageChange>()
    for (const change of packages) {
        const known = seen.get(change.name)
        const kept =
            !known || change.class === 'major' || known.class === 'patch' ?
                change
            :   known
        seen.set(change.name, {
            ...kept,
            files: [...(known?.files ?? []), ...(change.files ?? [])],
        })
    }
    return { packages: [...seen.values()], unreadable, back }
}

const PAGE = 100
export const STALE_DAYS = 14
const CLASS_GATE = 'patch or minor updates only'

export const holdsAsMajor = (a: Assessment, gate: Gate): boolean =>
    gate.name === CLASS_GATE && a.major

export const holdsForNow = (a: Assessment, gate: Gate): boolean =>
    gate.name === 'old enough'
    || (gate.name === 'every check is green' && a.checks.state === 'pending')
    || (gate.name === 'can be merged' && a.mergeable === null)

export async function assessPull(
    ctx: Ctx,
    app: App,
    settings: BotSettings,
    pull: GhPull,
    defaultGate: Gate,
): Promise<Assessment> {
    const repo = app.remote as string
    const now = ctx.now()
    const detail = await ghJson<PullDetail>(ctx, [
        'api',
        `repos/${repo}/pulls/${pull.number}`,
    ])
    const files = await ghJson<PullFile[]>(ctx, [
        'api',
        `repos/${repo}/pulls/${pull.number}/files?per_page=${PAGE}`,
    ])
    const commits = await ghJson<PullCommit[]>(ctx, [
        'api',
        `repos/${repo}/pulls/${pull.number}/commits?per_page=${PAGE}`,
    ])
    const sha = detail.head.sha
    const checks = await checksState(ctx, repo, sha)
    const ageHours = Math.floor(
        (now.getTime() - Date.parse(pull.createdAt)) / HOUR_MS,
    )
    const gates: Gate[] = []
    const gate = (
        name: string,
        ok: boolean,
        good: string,
        bad: string,
    ): void => {
        gates.push({ name, ok, detail: ok ? good : bad })
    }
    gate(
        'from a trusted robot',
        settings.authors.includes(pull.author),
        `${pull.author} is on the list`,
        `${pull.author} is not on the list of robots`,
    )
    const foreign = commits.filter(
        (c) => c.author?.login?.toLowerCase() !== pull.author.toLowerCase(),
    )
    gate(
        'only the robot pushed',
        foreign.length === 0 && commits.length > 0 && commits.length < PAGE,
        commits.length === 1 ?
            `the only commit is by ${pull.author}`
        :   `all ${commits.length} commits are by ${pull.author}`,
        commits.length === 0 ? 'the pull request has no commit'
        : foreign.length === 0 ?
            `${commits.length} commits are too many to check`
        :   `${plural(foreign.length, 'commit', 'commits')} on the branch ${foreign.length === 1 ? 'is' : 'are'} not by ${pull.author}`,
    )
    const stray = files.filter(
        (f) =>
            !isDependencyFile(f.filename)
            && !(f.filename.endsWith('.nix') && onlyHashLines(f.patch)),
    )
    gate(
        'only dependency files change',
        files.length > 0 && files.length < PAGE && stray.length === 0,
        `${plural(files.length, 'file', 'files')}, all manifests, lockfiles or pinned hashes`,
        files.length === 0 ? 'the pull request changes no file'
        : stray.length === 0 ? `${files.length} files are too many to check`
        : `it also changes ${stray
                .slice(0, 3)
                .map((f) => f.filename)
                .join(', ')}`,
    )
    const read = await readChanges(ctx, repo, files, detail.base.sha, sha)
    const kind = worst(read.packages)
    const safeClass = kind === 'patch' || kind === 'minor'
    const risky = read.packages.find((c) => c.class === 'major')
    gate(
        CLASS_GATE,
        read.unreadable.length === 0 && safeClass,
        `${summaryOf({ class: kind, packages: read.packages })}`,
        read.unreadable.length > 0 ?
            `the versions in ${read.unreadable[0]} cannot be read`
        : risky ?
            `major update of ${risky.name}${risky.from && risky.to ? ` (${risky.from} to ${risky.to})` : ' (added or removed)'}`
        :   'no version change could be read from the files',
    )
    gate(
        'nothing goes back to an older version',
        read.back.length === 0,
        'no package goes back',
        `it takes ${read.back[0]?.name} back from ${read.back[0]?.from} to ${read.back[0]?.to}`,
    )
    gate(
        'every check is green',
        checks.state === 'green',
        'every check on the head commit passed',
        checks.state === 'red' ? `${checks.failing.join(', ')} failed`
        : checks.state === 'pending' ? 'checks are still running'
        : 'no check ran on the head commit',
    )
    gates.push(defaultGate)
    gate(
        'not a draft',
        !detail.draft,
        'ready for review',
        'the pull request is a draft',
    )
    gate(
        'can be merged',
        detail.mergeable === true,
        'no conflict with the default branch',
        detail.mergeable === false ?
            'it conflicts with the default branch'
        :   'GitHub has not worked out yet whether it can merge',
    )
    gate(
        'old enough',
        ageHours >= settings.minAgeHours,
        `${ageHours} hours old, the cooldown is ${settings.minAgeHours}`,
        `${ageHours} hours old, the cooldown is ${settings.minAgeHours}`,
    )
    return {
        pull,
        action: 'none',
        class: kind,
        packages: read.packages,
        gates,
        reason: '',
        headRef: detail.head.ref,
        mergeable: detail.mergeable,
        replacedBy: null,
        missingFile: null,
        ageHours,
        checks,
        major:
            read.unreadable.length === 0
            && kind === 'major'
            && read.packages.every((c) => c.class !== 'major' || c.to !== null),
        files: files.map(({ filename, status, patch }) => ({
            path: filename,
            status,
            patch,
        })),
    }
}

async function missingTarget(
    ctx: Ctx,
    app: App,
    assessment: Assessment,
): Promise<string | null> {
    for (const file of assessment.files) {
        if (file.status !== 'modified' || !isDependencyFile(file.path)) continue
        if (
            (await ghRaw(
                ctx,
                app.remote as string,
                file.path,
                app.defaultBranch,
            )) === null
        )
            return file.path
    }
    return null
}

export async function assessAll(
    ctx: Ctx,
    app: App,
    settings: BotSettings,
): Promise<Assessment[]> {
    const repo = app.remote as string
    const pulls = (await listPulls(ctx, repo))
        .filter((pull) => !pull.draft)
        .filter((pull) => isRobot(pull, settings))
        .slice(0, MAX_BOT_PULLS)
    if (pulls.length === 0) return []
    const defaultGate = await defaultBranchGate(ctx, app)
    const out: Assessment[] = []
    for (const pull of pulls) {
        out.push(await assessPull(ctx, app, settings, pull, defaultGate))
    }
    for (const mine of out) {
        const newer = out.find(
            (other) =>
                other.pull.number !== mine.pull.number
                && other.pull.author === mine.pull.author
                && Date.parse(other.pull.createdAt)
                    > Date.parse(mine.pull.createdAt)
                && mine.packages.length > 0
                && mine.packages.every((change) =>
                    other.packages.some(
                        (c) =>
                            c.name === change.name
                            && c.to !== null
                            && change.to !== null
                            && compare(c.to, change.to) >= 0,
                    ),
                ),
        )
        const trusted = settings.authors.includes(mine.pull.author)
        const missing = trusted ? await missingTarget(ctx, app, mine) : null
        if (trusted && newer) {
            mine.action = 'close'
            mine.class = 'close'
            mine.replacedBy = newer.pull.number
            mine.reason = `#${newer.pull.number} replaces it: it updates the same packages`
        } else if (missing) {
            mine.action = 'close'
            mine.class = 'close'
            mine.missingFile = missing
            mine.reason = `${missing} no longer exists on ${app.defaultBranch}, so there is nothing to update`
        } else if (mine.gates.every((g) => g.ok)) {
            mine.action = 'merge'
            mine.reason = `safe to merge: ${summaryOf(mine)}`
        } else {
            mine.reason = mine.gates.find((g) => !g.ok)?.detail ?? ''
            if (mine.gates.every((g) => g.ok || holdsAsMajor(mine, g)))
                mine.action = 'ask'
        }
    }
    return out
}

// What the open robot updates move that are offered, or will be once they settle.
export async function robotMoves(ctx: Ctx, app: App): Promise<PackageChange[]> {
    const settings = await botSettings(ctx, app)
    if (settings.allowed === 'report') return []
    const now = ctx.now().getTime()
    const pulls = (await listPulls(ctx, app.remote as string))
        .filter((pull) => !pull.draft && isRobot(pull, settings))
        .filter(
            (pull) =>
                now - Date.parse(pull.updatedAt) < STALE_DAYS * 24 * HOUR_MS,
        )
        .slice(0, MAX_BOT_PULLS)
    const unasked = {
        name: 'the default branch is green',
        ok: true,
        detail: '',
    }
    const moves: PackageChange[] = []
    for (const pull of pulls) {
        const a = await assessPull(ctx, app, settings, pull, unasked)
        if (
            a.gates.every(
                (g) => g.ok || holdsForNow(a, g) || holdsAsMajor(a, g),
            )
        )
            moves.push(...a.packages)
    }
    return moves
}
