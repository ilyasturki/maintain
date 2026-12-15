import { realpath } from 'node:fs/promises'
import { basename, dirname, resolve, sep } from 'node:path'
import type { Ctx } from './ctx.ts'
import type { Db } from './db.ts'
import { ConfigError, UserError } from './errors.ts'
import { recordEvent } from './events.ts'
import { resolvePolicy } from './policy.ts'
import { collectTierSignals, guessTier } from './tier.ts'
import {
    type Json,
    type Mode,
    type Policy,
    STACKS,
    type Stack,
    type Tier,
} from './types.ts'

export type App = {
    id: string
    name: string
    path: string
    remote: string | null
    defaultBranch: string
    stacks: Stack[]
    tier: Tier
    policy: Partial<Policy>
    paused: boolean
    addedAt: string
}

type Row = Omit<App, 'stacks' | 'policy' | 'paused'> & {
    stacks: string
    policy: string
    paused: number
}

const ROW = `id, name, path, remote, default_branch AS defaultBranch, stacks,
    tier, policy, paused, added_at AS addedAt`

function toApp(row: Row): App {
    return {
        ...row,
        stacks: JSON.parse(row.stacks) as Stack[],
        policy: JSON.parse(row.policy) as Partial<Policy>,
        paused: row.paused === 1,
    }
}

export function listApps(db: Db): App[] {
    return db
        .query<Row, []>(`SELECT ${ROW} FROM apps ORDER BY id`)
        .all()
        .map(toApp)
}

export function findApp(db: Db, idOrPath: string): App | null {
    const row = db
        .query<Row, [string, string]>(
            `SELECT ${ROW} FROM apps WHERE lower(id) = lower(?) OR path = ?`,
        )
        .get(idOrPath, resolve(idOrPath))
    return row ? toApp(row) : null
}

export function requireApp(db: Db, idOrPath: string): App {
    const app = findApp(db, idOrPath)
    if (!app) throw new UserError(`no app "${idOrPath}": see \`maintain apps\``)
    return app
}

export function parseRemote(url: string): string | null {
    const match =
        /^(?:[\w.-]+@)?[\w.-]+:(?!\/)([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/.exec(
            url,
        )
        ?? /^(?:https?|ssh|git):\/\/(?:[^/@]+@)?[^/]+\/([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/.exec(
            url,
        )
    return match ? `${match[1]}/${match[2]}` : null
}

export async function detectStacks(ctx: Ctx, root: string): Promise<Stack[]> {
    const present = new Set(
        await ctx.glob(
            '{bun.lock,bun.lockb,package.json,flake.nix,go.mod,Cargo.toml,pyproject.toml}',
            root,
        ),
    )
    const found = new Set<Stack>()
    if (present.has('bun.lock') || present.has('bun.lockb')) found.add('bun')
    else if (present.has('package.json')) found.add('node')
    if (present.has('flake.nix')) found.add('nix')
    if (present.has('go.mod')) found.add('go')
    if (present.has('Cargo.toml')) found.add('rust')
    if (present.has('pyproject.toml')) found.add('python')
    return STACKS.filter((stack) => found.has(stack))
}

async function git(
    ctx: Ctx,
    cwd: string,
    args: string[],
): Promise<string | null> {
    const result = await ctx.exec('git', args, { cwd, timeoutMs: 15_000 })
    return result.code === 0 ? result.stdout.trim() : null
}

async function defaultBranch(ctx: Ctx, root: string): Promise<string> {
    const origin = await git(ctx, root, [
        'symbolic-ref',
        '--short',
        'refs/remotes/origin/HEAD',
    ])
    if (origin) return origin.replace(/^origin\//, '')
    const head = await git(ctx, root, ['symbolic-ref', '--short', 'HEAD'])
    return head ?? 'main'
}

export async function remoteHomepage(
    ctx: Ctx,
    repo: string,
): Promise<string | null> {
    try {
        const result = await ctx.exec(
            'gh',
            ['api', `repos/${repo}`, '--jq', '.homepage'],
            { timeoutMs: 10_000 },
        )
        const homepage = result.stdout.trim()
        return result.code === 0 && homepage ? homepage : null
    } catch {
        return null
    }
}

function slugify(name: string): string {
    const slug = name
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '')
    return slug || 'app'
}

export async function addApp(
    db: Db,
    ctx: Ctx,
    path: string,
): Promise<{ app: App; created: boolean }> {
    const absolute = resolve(path)
    let real: string
    try {
        real = await realpath(absolute)
    } catch {
        throw new UserError(`${path} does not exist`)
    }
    const top = await git(ctx, real, ['rev-parse', '--show-toplevel'])
    if (!top) throw new UserError(`${path} is not inside a git repository`)
    const root = await realpath(top)
    const existing = findApp(db, root)
    if (existing) return { app: existing, created: false }

    const remoteUrl = await git(ctx, root, ['remote', 'get-url', 'origin'])
    const name = basename(root)
    const base = slugify(name)
    const taken = (candidate: string): boolean =>
        db.query('SELECT 1 FROM apps WHERE id = ?').get(candidate) !== null
    let id = base
    if (taken(id)) {
        const parents = dirname(root)
            .split(sep)
            .filter(Boolean)
            .map(slugify)
            .toReversed()
        let prefix = ''
        for (const parent of parents) {
            prefix = prefix ? `${parent}-${prefix}` : parent
            id = `${prefix}-${base}`
            if (!taken(id)) break
        }
        for (let n = 2; taken(id); n++) id = `${prefix}-${base}-${n}`
    }
    const parsedRemote = remoteUrl ? parseRemote(remoteUrl) : null
    const guess = guessTier(
        await collectTierSignals(
            ctx,
            root,
            parsedRemote && /github\.com/.test(remoteUrl ?? '') ?
                await remoteHomepage(ctx, parsedRemote)
            :   null,
        ),
    )
    const app: App = {
        id,
        name,
        path: root,
        remote: parsedRemote,
        defaultBranch: await defaultBranch(ctx, root),
        stacks: await detectStacks(ctx, root),
        tier: guess.tier,
        policy: {},
        paused: false,
        addedAt: ctx.now().toISOString(),
    }
    db.transaction(() => {
        db.query(
            `INSERT INTO apps (id, name, path, remote, default_branch, stacks, tier, policy, paused, added_at)
             VALUES ($id, $name, $path, $remote, $defaultBranch, $stacks, $tier, $policy, 0, $addedAt)`,
        ).run({
            id: app.id,
            name: app.name,
            path: app.path,
            remote: app.remote,
            defaultBranch: app.defaultBranch,
            stacks: JSON.stringify(app.stacks),
            tier: app.tier,
            policy: JSON.stringify(app.policy),
            addedAt: app.addedAt,
        })
        recordEvent(db, {
            ts: app.addedAt,
            appId: app.id,
            findingId: null,
            actor: 'user',
            action: 'app_added',
            detail: {
                path: app.path,
                stacks: app.stacks,
                tierGuess: guess,
            } as Json,
        })
    })()
    return { app, created: true }
}

export function removeApp(db: Db, ctx: Ctx, app: App): void {
    db.transaction(() => {
        recordEvent(db, {
            ts: ctx.now().toISOString(),
            appId: app.id,
            findingId: null,
            actor: 'user',
            action: 'app_removed',
            detail: { path: app.path },
        })
        db.query('DELETE FROM apps WHERE id = ?').run(app.id)
    })()
}

export function setPaused(db: Db, ctx: Ctx, app: App, paused: boolean): App {
    db.transaction(() => {
        db.query('UPDATE apps SET paused = ? WHERE id = ?').run(
            paused ? 1 : 0,
            app.id,
        )
        recordEvent(db, {
            ts: ctx.now().toISOString(),
            appId: app.id,
            findingId: null,
            actor: 'user',
            action: paused ? 'app_paused' : 'app_resumed',
        })
    })()
    return { ...app, paused }
}

export async function scannableApps(
    db: Db,
    ctx: Ctx,
    configDirectory: string,
): Promise<App[]> {
    const out: App[] = []
    for (const app of listApps(db)) {
        if (app.paused) continue
        try {
            const { tier } = await resolvePolicy(ctx, app, configDirectory)
            if (tier !== 'archived') out.push(app)
        } catch (error) {
            if (!(error instanceof ConfigError)) throw error
            ctx.log('warn', `skipping ${app.id}: ${error.message}`)
        }
    }
    return out
}

export function setTier(db: Db, ctx: Ctx, app: App, tier: Tier): App {
    db.transaction(() => {
        db.query('UPDATE apps SET tier = ? WHERE id = ?').run(tier, app.id)
        recordEvent(db, {
            ts: ctx.now().toISOString(),
            appId: app.id,
            findingId: null,
            actor: 'user',
            action: 'tier_changed',
            detail: { from: app.tier, to: tier },
        })
    })()
    return { ...app, tier }
}

export function setMode(db: Db, ctx: Ctx, app: App, mode: Mode): App {
    const policy = { ...app.policy, mode }
    db.transaction(() => {
        db.query('UPDATE apps SET policy = ? WHERE id = ?').run(
            JSON.stringify(policy),
            app.id,
        )
        recordEvent(db, {
            ts: ctx.now().toISOString(),
            appId: app.id,
            findingId: null,
            actor: 'user',
            action: 'mode_changed',
            detail: { from: app.policy.mode ?? null, to: mode },
        })
    })()
    return { ...app, policy }
}
