import { readFileSync, readdirSync, realpathSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import type { Ctx } from '../core/ctx.ts'
import { safeGitOut } from '../core/git.ts'
import type { Db } from '../core/db.ts'
import { UserError } from '../core/errors.ts'
import {
    detectStacks,
    findApp,
    listApps,
    parseRemote,
} from '../core/registry.ts'
import { guessRepoTier } from '../core/tier.ts'
import type { Stack, Tier } from '../core/types.ts'

export type Candidate = {
    name: string
    path: string
    stacks: Stack[]
    remote: string | null
    lastCommit: string | null
    tier: Tier
    tierReasons: string[]
}

export type Discovery = {
    candidates: Candidate[]
    alreadyAdded: string[]
    skipped: { path: string; why: string }[]
}

const SKIP_DIRS = new Set(['node_modules', '.git', '.direnv', 'target', 'dist'])

function gitKind(path: string): 'repo' | 'worktree' | 'submodule' | null {
    const dotGit = join(path, '.git')
    let stat
    try {
        stat = statSync(dotGit)
    } catch {
        return null
    }
    if (stat.isDirectory()) return 'repo'
    const pointer = readFileSync(dotGit, 'utf8')
    if (pointer.includes('/worktrees/')) return 'worktree'
    if (pointer.includes('/modules/')) return 'submodule'
    return 'repo'
}

function walk(
    root: string,
    depth: number,
    found: string[],
    skipped: Discovery['skipped'],
    hidden = true,
): void {
    const kind = gitKind(root)
    if (kind === 'repo') {
        found.push(root)
        return
    }
    if (kind) {
        skipped.push({ path: root, why: kind })
        return
    }
    if (depth === 0) return
    let entries
    try {
        entries = readdirSync(root, { withFileTypes: true })
    } catch {
        return
    }
    for (const entry of entries.toSorted((a, b) =>
        a.name.localeCompare(b.name),
    )) {
        if (!entry.isDirectory() || SKIP_DIRS.has(entry.name)) continue
        if (!hidden && entry.name.startsWith('.')) continue
        walk(join(root, entry.name), depth - 1, found, skipped, hidden)
    }
}

export function findRepos(
    dirs: string[],
    depth: number,
    options: { hidden: boolean },
): string[] {
    const found: string[] = []
    for (const dir of dirs) {
        let real: string
        try {
            real = realpathSync(resolve(dir))
        } catch {
            continue
        }
        walk(real, depth, found, [], options.hidden)
    }
    return [...new Set(found)]
}

const TEMP_ROOTS = ['/tmp', '/var/tmp', '/private/tmp', '/private/var/folders']

function underTemp(path: string): boolean {
    const roots = [...TEMP_ROOTS, tmpdir()]
    return roots.some((root) => path === root || path.startsWith(`${root}/`))
}

const TEST_NAME = /^TEST(?![a-z])/

const git = (ctx: Ctx, cwd: string, args: string[]): Promise<string | null> =>
    safeGitOut(ctx, cwd, args, 15_000)

export async function discover(
    db: Db,
    ctx: Ctx,
    dirs: string[],
    depth: number,
): Promise<Discovery> {
    const found: string[] = []
    const rootOf = new Map<string, string>()
    const skipped: Discovery['skipped'] = []
    for (const dir of dirs) {
        let real: string
        try {
            real = realpathSync(resolve(dir))
        } catch {
            throw new UserError(`${dir} does not exist`)
        }
        const before = found.length
        walk(real, depth, found, skipped)
        for (const path of found.slice(before)) rootOf.set(path, real)
    }
    const out: Discovery = { candidates: [], alreadyAdded: [], skipped }
    const seen = new Set<string>()
    const registered = listApps(db)
    const siblings = [...new Set(found)].map((path) => ({
        id: path.split('/').at(-1) as string,
        path,
    }))
    for (const path of found) {
        if (seen.has(path)) continue
        seen.add(path)
        if (TEST_NAME.test(path.split('/').at(-1) as string)) {
            skipped.push({ path, why: 'test repository' })
            continue
        }
        if (underTemp(path) && !underTemp(rootOf.get(path) ?? path)) {
            skipped.push({ path, why: 'temp directory' })
            continue
        }
        if (findApp(db, path)) {
            out.alreadyAdded.push(path)
            continue
        }
        const remoteUrl = await git(ctx, path, ['remote', 'get-url', 'origin'])
        const last =
            (await git(ctx, path, ['log', '-1', '--format=%cI'])) || null
        const remote = remoteUrl ? parseRemote(remoteUrl) : null
        const guess = await guessRepoTier(ctx, path, remoteUrl, remote, [
            ...registered,
            ...siblings.filter((other) => other.path !== path),
        ])
        out.candidates.push({
            name: path.split('/').at(-1) as string,
            path,
            stacks: await detectStacks(ctx, path),
            remote,
            lastCommit: last,
            tier: guess.tier,
            tierReasons: guess.reasons,
        })
    }
    return out
}
