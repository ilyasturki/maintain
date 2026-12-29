import { realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, isAbsolute } from 'node:path'
import { BRAND } from '../core/brand.ts'
import { UsageError, UserError } from '../core/errors.ts'
import { type Db, openDb } from '../core/db.ts'
import { hasPackages } from '../detectors/security/vuln.ts'
import { noScanner } from './sentences.ts'
import type { Finding } from '../core/finding.ts'
import { type Lane, laneOf } from '../core/focus.ts'
import {
    addCopy,
    copyToChoose,
    forgetChosen,
    guessAddress,
    isAddress,
    isChosen,
    isCopy,
} from '../core/copies.ts'
import { resolvePolicy } from '../core/policy.ts'
import { tierDefaults } from '../core/policy-defaults.ts'
import { adopt, lookDir, refreshApp } from '../core/online.ts'
import { safeGitOut } from '../core/git.ts'
import { isGloballyPaused } from '../core/meta.ts'
import {
    type App,
    addApp,
    detectStacks,
    findApp,
    listApps,
    setFocus,
    setFreedom,
    setPaused,
    setRules,
    typeUrl,
    webAddress,
} from '../core/registry.ts'
import { scan } from '../core/scan.ts'
import { FOCUSES, type Focus, type Watcher } from '../core/types.ts'
import { findRepos } from '../daemon/discover.ts'
import { DETECTORS } from '../detectors/index.ts'
import { type Body, focusOf, freedomOf, mustOpen, textOf } from './actions.ts'
import { aiOf, enginesOf } from './ai.ts'
import { ended } from './headline.ts'
import { mustBeCovered } from './github.ts'
import { projectOf, requireProject } from './home.ts'
import { aiHold, holdWords, loadOutlook } from './outlook.ts'
import type {
    Chosen,
    FoundApp,
    Plan,
    PlanSentence,
    Project,
    Setup,
} from './product.ts'
import type { QueryEnv } from './queries.ts'

const DEPTH = 3
const MOST = 100

async function foundApps(env: QueryEnv, dirs: string[]): Promise<FoundApp[]> {
    const roots = dirs.length > 0 ? dirs : [homedir()]
    const paths = findRepos(roots, DEPTH, { hidden: dirs.length > 0 })
    const found = await Promise.all(
        paths.map(async (path): Promise<FoundApp | null> => {
            const last = await safeGitOut(
                env.ctx,
                path,
                ['log', '-1', '--format=%cI'],
                15_000,
            )
            if (!last && (await topOf(env, path)) !== realpathSync(path))
                return null
            return {
                path,
                name: basename(path),
                lastTouchedAt: last ? new Date(last).toISOString() : null,
                projectId: findApp(env.db, path)?.id ?? null,
            }
        }),
    )
    return found
        .filter((app) => app !== null)
        .toSorted((a, b) =>
            (b.lastTouchedAt ?? '').localeCompare(a.lastTouchedAt ?? ''),
        )
        .slice(0, MOST)
}

const PLANNED: Watcher[] = ['security', 'deps', 'ci']

type Seen = {
    lanes: Partial<Record<Lane, string[]>>
    yours: number
    noChecks: boolean
    securityChecked: boolean
    unscanned: boolean
    // It has a place online that did not answer, so nothing of it was read.
    unread?: boolean
}

const NOTHING_SEEN: Seen = {
    lanes: {},
    yours: 0,
    noChecks: false,
    securityChecked: false,
    unscanned: false,
    unread: true,
}

// A folder nobody looked at yet is scanned into a database that is thrown away.
async function lookAt(env: QueryEnv, path: string): Promise<Seen> {
    const app = findApp(env.db, path)
    const known =
        app
        && env.db
            .query(
                "SELECT 1 FROM runs WHERE app_id = ? AND watcher = 'security'",
            )
            .get(app.id)
    if (app && known) return seenIn(env.db, app.id)
    if (env.ctx.dry) return { ...NOTHING_SEEN, unscanned: true, unread: false }
    const db = openDb(':memory:')
    try {
        const ctx = { ...env.ctx, log: () => {} }
        const { app: fresh } = await addApp(db, ctx, path)
        const home = lookDir(env.home, path)
        // The copy made to choose from an address is already what is online.
        const seen =
            isChosen(env.home, fresh.path) ? fresh : (
                await adopt(db, ctx, home, fresh)
            )
        const lost =
            seen && isCopy(home, seen.path) ?
                await refreshApp(db, ctx, seen)
            :   null
        if (!seen || lost === 'gone' || lost === 'empty')
            return { ...NOTHING_SEEN }
        await scan(db, ctx, [fresh], {
            detectors: env.detectors ?? DETECTORS,
            watchers: PLANNED,
            timeoutMs: 60_000,
            home,
        })
        return seenIn(db, fresh.id)
    } finally {
        db.close()
    }
}

function seenIn(db: Db, appId: string): Seen {
    const rows = db
        .query<
            Pick<Finding, 'watcher' | 'detector' | 'kind' | 'fix' | 'title'>,
            [string]
        >(
            `SELECT watcher, detector, kind, fix, title FROM findings
             WHERE app_id = ? AND hold = 0
                AND state IN ('open', 'queued', 'fixing', 'proposed', 'needs_you')
             ORDER BY CASE severity WHEN 'critical' THEN 0 WHEN 'high' THEN 1
                WHEN 'medium' THEN 2 WHEN 'low' THEN 3 ELSE 4 END, first_seen`,
        )
        .all(appId)
    const lanes: Seen['lanes'] = {}
    let yours = 0
    let noChecks = false
    for (const row of rows) {
        const lane = laneOf(row)
        if (row.fix === 'manual' && lane !== 'other') yours++
        else if (['deterministic', 'agent', 'merge-pr'].includes(row.fix))
            if (row.detector === 'ci/missing') noChecks = true
            else (lanes[lane] ??= []).push(row.title)
    }
    const unchecked = db
        .query(
            `SELECT 1 FROM runs WHERE watcher = 'security' AND (ok = 0 OR error IS NOT NULL)
                AND id IN (SELECT MAX(id) FROM runs WHERE app_id = ? GROUP BY detector)`,
        )
        .get(appId)
    return {
        lanes,
        yours,
        noChecks,
        securityChecked: !unchecked,
        unscanned: noScanner(db, appId),
    }
}

const many = (n: number, one: string, more: string): string =>
    n === 1 ? `1 ${one}` : `${n} ${more}`

const say = (kind: PlanSentence['kind'], sentence: string): PlanSentence => ({
    kind,
    sentence,
})

function sentencesFor(
    focus: Focus,
    { lanes, yours, noChecks, securityChecked, unscanned, unread }: Seen,
    hasBlocks: boolean,
    packaged: boolean,
): PlanSentence[] {
    if (unread)
        return [
            say(
                'look',
                'Look at your app once it can be reached online: it did not answer just now',
            ),
        ]
    const holes = lanes.security?.length ?? 0
    const broken = lanes.breakage?.length ?? 0
    const updates = lanes.update ?? []
    const close = say(
        'repair',
        `Close ${many(holes, 'security hole', 'security holes')}`,
    )
    const checks = say('repair', 'Add checks that run each time it changes')
    const fixing = say(
        'repair',
        broken ?
            `Repair ${many(broken, 'thing that stopped working', 'things that stopped working')}`
        :   'Repair whatever stops working',
    )
    const repairs =
        !noChecks ? [fixing]
        : broken ? [fixing, checks]
        : [checks]
    const asked = say('new', 'Do what you ask for before anything else')
    const needsYou =
        yours ?
            [
                say(
                    'look',
                    `Show you what to do about ${many(yours, 'problem', 'problems')} only you can solve`,
                ),
            ]
        :   []
    if (focus === 'fix')
        return [
            ...repairs,
            say(
                'look',
                'Read the app and look for up to 5 bugs, the ones its users would feel first',
            ),
            say('repair', 'Repair them, and add nothing new'),
            ...(holes ?
                [
                    say(
                        'look',
                        `Leave ${many(holes, 'security hole', 'security holes')} as found: the Maintain job closes them`,
                    ),
                ]
            :   []),
            ...needsYou,
        ]
    if (focus === 'build')
        return [
            asked,
            say(
                'look',
                'Read the app and suggest up to 3 small ideas, starting none without your yes',
            ),
            ...(holes ? [close] : []),
            ...repairs,
            ...needsYou,
        ]
    const watched =
        holes ? [close]
        : unscanned || !packaged ? []
        : securityChecked ?
            [say('look', 'Watch for security holes: none found today')]
        :   [
                say(
                    'look',
                    'Check for security holes, which could not be done just now',
                ),
            ]
    return [
        ...(needsYou.length && hasBlocks ? [] : [asked]),
        ...watched,
        ...repairs,
        ...(updates.length === 1 ? [say('update', updates[0] as string)]
        : updates.length > 1 ?
            [say('update', `Make ${updates.length} updates, one at a time`)]
        : hasBlocks ? [say('update', 'Keep its building blocks up to date')]
        : []),
        ...needsYou,
    ]
}

export async function planOf(
    env: QueryEnv,
    path: string,
    focus: Focus,
): Promise<Plan> {
    const real = appFolder(path)
    if (!(await topOf(env, real))) throw new UsageError(NO_HISTORY)
    const app = findApp(env.db, real)
    const [seen, stacks, packages, outlook] = await Promise.all([
        lookAt(env, real),
        detectStacks(env.ctx, real),
        hasPackages(env.ctx, { path: real } as App),
        loadOutlook(env),
    ])
    const stopped = aiHold(env)
    const { policy } = await resolvePolicy(
        env.ctx,
        app ?? ({ path: real, tier: 'other', policy: {} } as unknown as App),
        env.configDir,
        tierDefaults,
    )
    return {
        projectId: app?.id ?? null,
        path: real,
        focus,
        sentences: sentencesFor(focus, seen, stacks.length > 0, packages).slice(
            0,
            5,
        ),
        mostADay: policy.maxFixesPerDay,
        waits:
            isGloballyPaused(env.db) ?
                'Everything is paused. It starts once you resume.'
            : !outlook.running ?
                env.ctx.dry ?
                    'Nothing is worked on in a dry run.'
                :   `It starts once ${BRAND} is started.`
            : stopped ? ended(holdWords(env, outlook, stopped))
            : null,
    }
}

const NO_HISTORY =
    'This folder keeps no history of its changes, so nothing done there could be undone. Choose another one, or ask the AI tool that made this app to start that history'

const topOf = (env: QueryEnv, path: string): Promise<string | null> =>
    safeGitOut(env.ctx, path, ['rev-parse', '--show-toplevel'], 15_000)

const fromHome = (path: string): string => path.replace(/^~(?=\/|$)/, homedir())

const urlOf = ({ url }: Body): string | null => {
    if (url !== undefined && url !== null && typeof url !== 'string')
        throw new UsageError('This is not a web address')
    return webAddress(url ?? null)
}

export async function chooseApp(env: QueryEnv, body: Body): Promise<Chosen> {
    const { db, ctx, home } = env
    const address = fromHome(
        textOf(body, 'address', 'Paste the address of your app'),
    )
    if (isAddress(address)) await mustBeCovered(env, address)
    const url = urlOf(body)
    if (url && body.sure !== true) await mustOpen(ctx, url)
    if (isAddress(address))
        return { ...(await copyToChoose(db, ctx, home, address)), address }
    const top = await topOf(env, appFolder(address))
    if (!top) throw new UsageError(NO_HISTORY)
    await forgetChosen(home)
    return { path: top, address: '', name: basename(top) }
}

function appFolder(path: string): string {
    if (!isAbsolute(path))
        throw new UsageError('Give the full address of the folder')
    try {
        return realpathSync(path)
    } catch {
        throw new UsageError('This folder does not exist on this computer')
    }
}

export async function addProject(env: QueryEnv, body: Body): Promise<Project> {
    const { db, ctx, home } = env
    const address = fromHome(
        textOf(body, 'address', 'Paste the address of your app'),
    )
    const focus = body.focus === undefined ? null : focusOf(body)
    const freedom = body.freedom === undefined ? null : freedomOf(body)
    const url = urlOf(body)
    const rule = typeof body.rule === 'string' ? body.rule.trim() : ''
    if (rule.length > 300)
        throw new UsageError('Keep the rule under 300 characters')
    let app: App
    if (isAddress(address)) {
        await mustBeCovered(env, address)
        app = (await addCopy(db, ctx, home, address)).app
    } else {
        const added = await addApp(db, ctx, appFolder(address)).catch(
            (error: unknown) => {
                throw error instanceof UserError ?
                        new UsageError(NO_HISTORY)
                    :   error
            },
        )
        app = await guessAddress(db, ctx, added.app)
    }
    if (url) app = typeUrl(db, app, url)
    if (rule && !app.rules?.includes(rule))
        app = setRules(db, ctx, app, [...(app.rules ?? []), rule])
    const known = Boolean(app.focus)
    if (focus) app = setFocus(db, ctx, app, focus)
    if (freedom && !known) app = setFreedom(db, ctx, app, freedom)
    if (focus && app.paused) setPaused(db, ctx, app, false)
    env.runner?.nudge(app.id)
    return projectOf(env, app.id)
}

export async function setupOf(
    env: QueryEnv,
    query: URLSearchParams,
): Promise<Setup> {
    const project = query.get('project')
    const path = project ? requireProject(env, project).path : query.get('path')
    const focus = (query.get('focus') ?? 'maintain') as Focus
    if (!FOCUSES.includes(focus)) focusOf({ focus })
    const [{ ai }, engines, apps, plan] = await Promise.all([
        aiOf(env),
        enginesOf(env),
        foundApps(env, query.getAll('dir').filter(Boolean)),
        path ? planOf(env, path, focus) : null,
    ])
    return {
        needed: !listApps(env.db).some((app) => app.focus),
        ai,
        engines,
        apps,
        plan,
    }
}

export async function startSetup(env: QueryEnv, body: Body): Promise<Project> {
    const focus = focusOf(body)
    const address = body.address ?? textOf(body, 'path', 'Choose an app first')
    return addProject(env, { ...body, address, focus })
}
