import { realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, isAbsolute } from 'node:path'
import { UsageError, UserError } from '../core/errors.ts'
import { kindOf, laneRank } from '../core/focus.ts'
import { safeGitOut } from '../core/git.ts'
import {
    addApp,
    detectStacks,
    findApp,
    listApps,
    setFocus,
    setFreedom,
    setPaused,
    setUrl,
} from '../core/registry.ts'
import { getFinding } from '../core/finding.ts'
import { FOCUSES, type Focus } from '../core/types.ts'
import { findRepos } from '../daemon/discover.ts'
import { type Body, focusOf, freedomOf, textOf } from './actions.ts'
import { aiOf } from './ai.ts'
import { projectOf } from './home.ts'
import type { FoundApp, Plan, PlanSentence, Project, Setup } from './product.ts'
import type { QueryEnv } from './queries.ts'

const DEPTH = 3
const MOST = 100

async function foundApps(env: QueryEnv, dirs: string[]): Promise<FoundApp[]> {
    const roots = dirs.length > 0 ? dirs : [homedir()]
    const paths = findRepos(roots, DEPTH, { hidden: dirs.length > 0 })
    const found = await Promise.all(
        paths.map(async (path): Promise<FoundApp> => {
            const last = await safeGitOut(
                env.ctx,
                path,
                ['log', '-1', '--format=%cI'],
                15_000,
            )
            return {
                path,
                name: basename(path),
                lastTouchedAt: last ? new Date(last).toISOString() : null,
                projectId: findApp(env.db, path)?.id ?? null,
            }
        }),
    )
    return found
        .toSorted((a, b) =>
            (b.lastTouchedAt ?? '').localeCompare(a.lastTouchedAt ?? ''),
        )
        .slice(0, MOST)
}

const FIRST: Record<Focus, PlanSentence[]> = {
    maintain: [
        { sentence: 'Look for security holes and close them', kind: 'repair' },
        { sentence: 'Repair what stopped working', kind: 'repair' },
        { sentence: 'Update its building blocks', kind: 'update' },
    ],
    fix: [
        { sentence: 'Look for what is broken', kind: 'look' },
        { sentence: 'Repair it, and add nothing new', kind: 'repair' },
    ],
    build: [
        { sentence: 'Develop what you ask for', kind: 'new' },
        { sentence: 'Suggest ideas, and wait for your yes', kind: 'look' },
        { sentence: 'Repair what stopped working', kind: 'repair' },
    ],
}

const WAITING: Record<'update' | 'repair' | 'new', [string, string]> = {
    repair: ['1 repair is waiting already', 'repairs are waiting already'],
    update: ['1 update is waiting already', 'updates are waiting already'],
    new: ['1 new thing is waiting already', 'new things are waiting already'],
}

export async function planOf(
    env: QueryEnv,
    path: string,
    focus: Focus,
): Promise<Plan> {
    const real = appFolder(path)
    if (
        (await safeGitOut(env.ctx, real, ['rev-parse', '--git-dir'], 15_000))
        === null
    )
        throw new UsageError(NO_HISTORY)
    const app = findApp(env.db, real)
    const counts = new Map<'update' | 'repair' | 'new', number>()
    if (app)
        for (const { id } of env.db
            .query<{ id: string }, [string]>(
                "SELECT id FROM findings WHERE app_id = ? AND state = 'open' AND hold = 0 AND fix IN ('deterministic', 'agent', 'merge-pr')",
            )
            .all(app.id)) {
            const finding = getFinding(env.db, id)
            if (!finding || laneRank(focus, finding) === null) continue
            const kind = kindOf(finding)
            counts.set(kind, (counts.get(kind) ?? 0) + 1)
        }
    const known = [...counts].map(([kind, n]): PlanSentence => ({
        sentence: n === 1 ? WAITING[kind][0] : `${n} ${WAITING[kind][1]}`,
        kind,
    }))
    const hasBlocks = (await detectStacks(env.ctx, real)).length > 0
    return {
        projectId: app?.id ?? null,
        path: real,
        focus,
        sentences: [
            ...known,
            ...FIRST[focus].filter((s) => hasBlocks || s.kind !== 'update'),
        ],
        share: null,
    }
}

const NO_HISTORY =
    'This folder keeps no history of its changes, so nothing could be undone. Ask your AI tool to turn it into a git project first'

function appFolder(path: string): string {
    if (!isAbsolute(path))
        throw new UsageError('Give the full address of the folder')
    try {
        return realpathSync(path)
    } catch {
        throw new UsageError('This folder does not exist on this computer')
    }
}

export async function setupOf(
    env: QueryEnv,
    query: URLSearchParams,
): Promise<Setup> {
    const path = query.get('path')
    const focus = (query.get('focus') ?? 'maintain') as Focus
    if (!FOCUSES.includes(focus)) focusOf({ focus })
    const [{ ai }, apps, plan] = await Promise.all([
        aiOf(env),
        foundApps(env, query.getAll('dir').filter(Boolean)),
        path ? planOf(env, path, focus) : null,
    ])
    return {
        needed: !listApps(env.db).some((app) => app.focus),
        ai,
        apps,
        plan,
    }
}

export async function startSetup(env: QueryEnv, body: Body): Promise<Project> {
    const { db, ctx } = env
    const focus = focusOf(body)
    const freedom = body.freedom === undefined ? null : freedomOf(body)
    const folder = appFolder(textOf(body, 'path', 'Choose an app first'))
    const url =
        body.url === undefined || body.url === null || body.url === '' ?
            null
        :   textOf(body, 'url', 'This is not a web address')
    let { app } = await addApp(db, ctx, folder).catch((error: unknown) => {
        throw error instanceof UserError ? new UsageError(NO_HISTORY) : error
    })
    if (url) app = setUrl(db, app, url)
    app = setFocus(db, ctx, app, focus)
    if (freedom) app = setFreedom(db, ctx, app, freedom)
    if (app.paused) setPaused(db, ctx, app, false)
    env.runner?.nudge(app.id)
    return projectOf(env, app.id)
}
