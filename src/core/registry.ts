import { plainlyPublic } from '../fix/outside.ts'
import { isBranchName } from './names.ts'
import { realpath } from 'node:fs/promises'
import { basename, dirname, resolve, sep } from 'node:path'
import type { Ctx } from './ctx.ts'
import { safeGitOut } from './git.ts'
import type { Db } from './db.ts'
import { ConfigError, UsageError, UserError } from './errors.ts'
import { recordEvent } from './events.ts'
import { getMeta, setMeta } from './meta.ts'
import { TransitionError } from './finding.ts'
import { forgetYeses } from './yes.ts'
import { freedomOfMode, modeOfFreedom } from './focus.ts'
import { resolvePolicy } from './policy.ts'
import { guessRepoTier } from './tier.ts'
import {
    currentMode,
    type Focus,
    type Freedom,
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
    focus?: Focus | null
    freedom?: Freedom | null
    rules?: string[]
    url?: string | null
    picture?: string | null
    pausedAt?: string | null
    startedAt?: string | null
}

type Row = Omit<App, 'stacks' | 'policy' | 'paused' | 'rules'> & {
    rules: string
    stacks: string
    policy: string
    paused: number
}

const ROW = `id, name, path, remote, default_branch AS defaultBranch, stacks,
    tier, policy, paused, added_at AS addedAt, focus, freedom, rules, url, picture,
    paused_at AS pausedAt, started_at AS startedAt`

function toApp(row: Row): App {
    const policy = JSON.parse(row.policy) as Partial<Policy>
    if (policy.mode) policy.mode = currentMode(policy.mode) as Mode
    return {
        ...row,
        stacks: JSON.parse(row.stacks) as Stack[],
        policy,
        paused: row.paused === 1,
        rules: JSON.parse(row.rules) as string[],
    }
}

export function listApps(db: Db): App[] {
    return db
        .query<Row, []>(`SELECT ${ROW} FROM apps ORDER BY id`)
        .all()
        .map(toApp)
}

export const goneKey = (appId: string): string => `folder_gone:${appId}`

export const folderKey = (appId: string): string => `folder:${appId}`

// The folder someone works in, for an app that is looked at in a copy of what is online.
export const ownFolder = (db: Db, appId: string): string | null =>
    getMeta(db, folderKey(appId))

export function findApp(db: Db, idOrPath: string): App | null {
    const path = resolve(idOrPath)
    const row = db
        .query<Row, [string, string, string]>(
            `SELECT ${ROW} FROM apps WHERE lower(id) = lower(?) OR path = ?
             OR id IN (SELECT substr(key, 8) FROM meta WHERE key LIKE 'folder:%' AND value = ?)`,
        )
        .get(idOrPath, path, path)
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

const git = (ctx: Ctx, cwd: string, args: string[]): Promise<string | null> =>
    safeGitOut(ctx, cwd, args, 15_000)

async function defaultBranch(ctx: Ctx, root: string): Promise<string> {
    const origin = await git(ctx, root, [
        'symbolic-ref',
        '--short',
        'refs/remotes/origin/HEAD',
    ])
    const name =
        origin?.replace(/^origin\//, '')
        ?? (await git(ctx, root, ['symbolic-ref', '--short', 'HEAD']))
    return name && isBranchName(name) ? name : 'main'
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
    given: { name?: string; remote?: string | null } = {},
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
    const name = given.name ?? basename(root)
    const base = slugify(basename(root))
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
    const parsedRemote =
        given.remote !== undefined ? given.remote
        : remoteUrl ? parseRemote(remoteUrl)
        : null
    const guess = await guessRepoTier(
        ctx,
        root,
        remoteUrl,
        parsedRemote,
        listApps(db),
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
        forgetYeses(db, app.id)
        db.query('DELETE FROM apps WHERE id = ?').run(app.id)
        setMeta(db, folderKey(app.id), null)
        setMeta(db, goneKey(app.id), null)
        setMeta(db, `online:${app.id}`, null)
        setMeta(db, `start:${app.id}`, null)
        setMeta(db, typedKey(app.id), null)
    })()
}

export function setPaused(db: Db, ctx: Ctx, app: App, paused: boolean): App {
    const pausedAt = paused ? ctx.now().toISOString() : null
    db.transaction(() => {
        db.query('UPDATE apps SET paused = ?, paused_at = ? WHERE id = ?').run(
            paused ? 1 : 0,
            pausedAt,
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
    return { ...app, paused, pausedAt }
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

function saveChoice(
    db: Db,
    ctx: Ctx,
    app: App,
    next: { mode: Mode; focus: Focus; freedom: Freedom },
    action: string,
    detail: Json,
): App {
    const policy = { ...app.policy, mode: next.mode }
    const ts = ctx.now().toISOString()
    const startedAt = app.startedAt ?? ts
    db.transaction(() => {
        db.query(
            'UPDATE apps SET policy = ?, focus = ?, freedom = ?, started_at = ? WHERE id = ?',
        ).run(
            JSON.stringify(policy),
            next.focus,
            next.freedom,
            startedAt,
            app.id,
        )
        recordEvent(db, {
            ts,
            appId: app.id,
            findingId: null,
            actor: 'user',
            action,
            detail,
        })
    })()
    return {
        ...app,
        policy,
        focus: next.focus,
        freedom: next.freedom,
        startedAt,
    }
}

export function setMode(
    db: Db,
    ctx: Ctx,
    app: App,
    mode: Mode,
    via = 'mode command',
): App {
    return saveChoice(
        db,
        ctx,
        app,
        {
            mode,
            focus: app.focus ?? 'maintain',
            freedom:
                mode === 'auto' && app.freedom === 'everything' ?
                    'everything'
                :   freedomOfMode(mode),
        },
        'mode_changed',
        { from: app.policy.mode ?? null, to: mode, via },
    )
}

export function setFocus(db: Db, ctx: Ctx, app: App, focus: Focus): App {
    const freedom = app.freedom ?? 'ask'
    return saveChoice(
        db,
        ctx,
        app,
        { mode: modeOfFreedom(freedom), focus, freedom },
        'focus_changed',
        { from: app.focus ?? null, to: focus },
    )
}

export function setFreedom(db: Db, ctx: Ctx, app: App, freedom: Freedom): App {
    if (!app.focus) throw new TransitionError('Choose a job for this app first')
    return saveChoice(
        db,
        ctx,
        app,
        { mode: modeOfFreedom(freedom), focus: app.focus, freedom },
        'freedom_changed',
        { from: app.freedom ?? null, to: freedom },
    )
}

const MAX_RULES = 30
const MAX_RULE = 300

export function setRules(db: Db, ctx: Ctx, app: App, given: string[]): App {
    const rules = given
        .map((rule) => rule.replace(/\s+/g, ' ').trim())
        .filter(Boolean)
    if (rules.length > MAX_RULES || rules.some((r) => r.length > MAX_RULE))
        throw new UsageError(
            `Keep to ${MAX_RULES} rules of ${MAX_RULE} characters at most`,
        )
    db.transaction(() => {
        db.query('UPDATE apps SET rules = ? WHERE id = ?').run(
            JSON.stringify(rules),
            app.id,
        )
        recordEvent(db, {
            ts: ctx.now().toISOString(),
            appId: app.id,
            findingId: null,
            actor: 'user',
            action: 'rules_changed',
            detail: { rules },
        })
    })()
    return { ...app, rules }
}

export function webAddress(given: string | null): string | null {
    const text = given?.trim()
    if (!text) return null
    const parsed = URL.parse(
        /^[a-z]+:\/\//i.test(text) ? text : `https://${text}`,
    )
    if (!parsed || !/^https?:$/.test(parsed.protocol) || parsed.username)
        throw new UsageError('This is not a web address')
    return parsed.href
}

const typedKey = (id: string): string => `typed-address:${id}`

export const isTyped = (db: Db, app: App): boolean =>
    Boolean(app.url) && getMeta(db, typedKey(app.id)) === app.url

export function typeUrl(db: Db, app: App, given: string | null): App {
    const typed = setUrl(db, app, given)
    setMeta(db, typedKey(app.id), typed.url ?? null)
    return typed
}

// A private address nobody typed reads as none, so that its owner can type it.
export const addressOf = (db: Db, app: App): string | null =>
    app.url && (isTyped(db, app) || plainlyPublic(app.url)) ? app.url : null

export function setUrl(db: Db, app: App, given: string | null): App {
    const url = webAddress(given)
    db.query('UPDATE apps SET url = ? WHERE id = ?').run(url, app.id)
    return { ...app, url }
}
