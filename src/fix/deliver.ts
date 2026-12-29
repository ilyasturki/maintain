import { isPublic, publicFetch } from './outside.ts'
import { type Attempt, updateAttempt } from '../core/attempts.ts'
import { patchChange, recordState } from '../core/changes.ts'
import { existsSync } from 'node:fs'
import { isCopy } from '../core/copies.ts'
import type { Finding } from '../core/finding.ts'
import { recordRunEvent } from '../core/live.ts'
import { DEFAULT_NETWORK_PROBE } from '../core/prod-config.ts'
import { refreshApp } from '../core/online.ts'
import { dropSending } from '../core/sending.ts'
import {
    type App,
    listApps,
    ownFolder,
    addressOf,
    isTyped,
} from '../core/registry.ts'
import pkg from '../../package.json' with { type: 'json' }
import { readDeploys } from '../detectors/prod/deploys.ts'
import { request } from '../detectors/prod/net.ts'
import { SAVED_BRANCH, contains, push, syncClone } from './clone.ts'
import { ENDINGS, type Ending } from './endings.ts'
import type { FixEnv } from './env.ts'
import { carry, commitTree } from './folder.ts'
import { gitOut, readOwner } from './git.ts'
import { readChange, stoppedByRules } from './judge.ts'
import { checkedOutAt } from './publish.ts'
import type { Diff } from './gates.ts'
import { keepPictures } from './pictures.ts'
import { reprove } from './reprove.ts'
import { newDoubt } from './sight.ts'
import type { Stuck } from './stuck.ts'

export type Place = 'sent' | 'saved'

export type Delivered =
    | { ok: true; sha: string; place: Place }
    | { ok: false; reason: string; ending: Ending; stuck?: Stuck }

type Pushed = { ok: true; place: Place } | { ok: false; error: string }

export async function pushHome(
    env: FixEnv,
    app: App,
    dir: string,
    baseRef: string,
    commit: string,
): Promise<Pushed> {
    const online = baseRef.startsWith('upstream/')
    const free =
        online
        || (await checkedOutAt(env, app.path, app.defaultBranch)) === null
    const pushed = await push(env, app, dir, online, [
        `${commit}:refs/heads/${free ? app.defaultBranch : SAVED_BRANCH}`,
    ])
    return pushed.code === 0 ?
            { ok: true, place: online ? 'sent' : 'saved' }
        :   {
                ok: false,
                error: (pushed.stderr || pushed.stdout).trim().slice(0, 400),
            }
}

export const isBehind = (error: string): boolean =>
    /non-fast-forward|fetch first|cannot lock ref/i.test(error)

export const refusal = (error: string): Ending =>
    (
        !/returned error: 40[13]\b/.test(error)
        && /could not resolve host|unable to access|timed out|connection|not appear to be a git repository|could not read from remote/i.test(
            error,
        )
    ) ?
        ENDINGS.notSent
    :   ENDINGS.refused

const ROUNDS = 3

async function moveOnto(
    env: FixEnv,
    dir: string,
    branch: string,
    base: string,
    proven: string | null,
): Promise<{ tip: string } | { clash: string }> {
    const treeOf = (ref: string): Promise<string> =>
        gitOut(env, dir, ['rev-parse', '--verify', `${ref}^{tree}`])
    const commits = await gitOut(env, dir, [
        'rev-list',
        '--reverse',
        '--topo-order',
        '--no-merges',
        `${base}..${branch}`,
        // Only the change itself is replayed: what was rewritten online stays gone.
        ...(proven ? [`^${proven}`] : []),
    ])
    let tip = base
    for (const commit of commits.split('\n').filter(Boolean)) {
        const merged = await carry(env, dir, {
            from: `${commit}^`,
            to: commit,
            onto: tip,
        })
        if ('clash' in merged) return merged
        if (merged.tree === (await treeOf(tip))) continue
        const [name = '', email = '', date = '', ...message] = (
            await gitOut(env, dir, [
                'log',
                '-1',
                '--format=%an%n%ae%n%aI%n%B',
                commit,
            ])
        ).split('\n')
        tip = await commitTree(env, dir, {
            tree: merged.tree,
            parents: [tip],
            message: `${message.join('\n').trim()}\n`,
            extra: {
                GIT_AUTHOR_NAME: name,
                GIT_AUTHOR_EMAIL: email,
                GIT_AUTHOR_DATE: date,
            },
        })
    }
    return { tip }
}

// The clone holds `branch`, proven on `attempt.baseSha`. The app may have moved since.
export async function deliver(
    env: FixEnv,
    finding: Finding,
    app: App,
    branch: string,
    attempt: Attempt,
    // Throws when the owner took it back while it was being proven again.
    beforeSending: (sha: string) => void,
    alone = false,
): Promise<Delivered> {
    let last = ''
    let from = attempt.baseSha
    for (let round = 0; round < ROUNDS; round++) {
        const { dir, baseRef } = await syncClone(env, app)
        const base = await gitOut(env, dir, ['rev-parse', baseRef])
        const tip = await gitOut(env, dir, ['rev-parse', branch])
        // A stop between the sending and its record: it is there already.
        if (await contains(env, dir, base, tip))
            return {
                ok: true,
                sha: tip,
                place: baseRef.startsWith('upstream/') ? 'sent' : 'saved',
            }
        // Rewritten online: the change still sits on what was taken out.
        const rewritten =
            from !== null && !(await contains(env, dir, base, from))
        if (rewritten || !(await contains(env, dir, branch, base))) {
            const moved = await moveOnto(env, dir, branch, base, from)
            if ('clash' in moved)
                return {
                    ok: false,
                    reason: `the change conflicts with ${baseRef}: ${moved.clash}`,
                    ending: ENDINGS.movedClash,
                }
            if (moved.tip === base)
                return {
                    ok: false,
                    reason: `${baseRef} already holds this change`,
                    ending: ENDINGS.already,
                }
            await gitOut(env, dir, [
                'update-ref',
                `refs/heads/${branch}`,
                moved.tip,
            ])
            from = base
            const again = await reprove(env, finding, app, dir, branch, {
                ...attempt,
                baseSha: base,
            })
            if (!again.ok)
                return {
                    ok: false,
                    reason: `${baseRef} moved and the checks fail on the new commit: ${again.reason}`,
                    ending: ENDINGS.movedBreaks,
                }
            const stuck = await stoppedByRules(
                env,
                app,
                finding,
                attempt.proofs,
                () =>
                    readChange(
                        env,
                        app,
                        finding,
                        dir,
                        base,
                        again.diff as Diff,
                    ),
                undefined,
                alone,
            )
            if (stuck)
                return {
                    ok: false,
                    reason: stuck.reason,
                    ending: ENDINGS.rulesUnread,
                    stuck,
                }
            const doubt = newDoubt(attempt.proofs, again.proofs)
            if (doubt !== null) {
                keepPictures(env, {
                    id: finding.id,
                    paths: again.diff?.changes.map(({ path }) => path) ?? [],
                    opening: again.opening ?? null,
                })
                updateAttempt(env.db, finding.id, attempt.n, {
                    proofs: [
                        ...attempt.proofs.filter(
                            ({ name }) => !name.startsWith('start:'),
                        ),
                        ...again.proofs.filter(({ name }) =>
                            name.startsWith('start:'),
                        ),
                    ],
                })
                return {
                    ok: false,
                    reason: `${baseRef} moved: ${doubt}`,
                    ending: ENDINGS.looksDifferent,
                }
            }
        }
        const sha = await gitOut(env, dir, ['rev-parse', branch])
        beforeSending(sha)
        const pushed = await pushHome(env, app, dir, baseRef, sha)
        if (pushed.ok) return { ok: true, sha, place: pushed.place }
        last = pushed.error
        // Turned away, so nothing was sent: a no or a stop is taken again.
        dropSending(env.db, finding.id)
        if (!isBehind(last)) break
        recordRunEvent(env.db, {
            ts: env.ctx.now().toISOString(),
            appId: finding.appId,
            changeId: finding.id,
            kind: 'state',
            sentence: 'It moved online, so it is being brought up to date',
        })
    }
    return { ok: false, reason: `push failed: ${last}`, ending: refusal(last) }
}

async function ownCopyNote(
    env: Pick<FixEnv, 'db' | 'ctx' | 'home'>,
    app: App,
    place: Place,
    sha: string,
    undone: string | null,
): Promise<string | null> {
    let folder = ownFolder(env.db, app.id)
    if (!isCopy(env.home, app.path)) folder = app.path
    else if (!folder || !existsSync(folder)) return null
    const has = async (commit: string): Promise<boolean> =>
        (
            await readOwner(env, folder, [
                'merge-base',
                '--is-ancestor',
                commit,
                `refs/heads/${app.defaultBranch}`,
            ])
        ).code === 0
    if (await has(sha)) return null
    if (undone !== null)
        return (await has(undone)) ?
                "The folder on this computer still has it: bring it up to date from the app's page."
            :   null
    return place === 'sent' ?
            "The folder on this computer does not have it yet: bring it there from the app's page."
        :   "It is kept beside the folder on this computer: bring it there from the app's page."
}

export async function recordDelivery(
    env: FixEnv,
    app: App,
    id: string,
    place: Place,
    sha: string,
    undone: string | null = null,
): Promise<void> {
    if (isCopy(env.home, app.path))
        await refreshApp(env.db, env.ctx, app, 'now')
    patchChange(env.db, id, {
        delivery: place,
        deliveryAt: env.ctx.now().toISOString(),
        deliveryNote: await ownCopyNote(env, app, place, sha, undone),
    })
}

const MINUTE = 60_000
const REBUILD_MS = 2 * MINUTE
const SILENT_MS = 30 * MINUTE
const FOLLOW_MS = 24 * 60 * MINUTE

const SITE_DOWN = {
    failure: 'It was sent, but your site does not answer.',
    failureNext: 'Undo it to go back to how it was before.',
}
const SITE_DOWN_UNDONE = {
    failure: 'It was undone, but your site does not answer.',
    failureNext: 'Open your site to see, or ask for a repair.',
}
const SITE_LATE = {
    failure: 'It was sent, but your site still shows the version before it.',
    failureNext: 'Look at the place that hosts your site, or undo it.',
}

type Sent = {
    id: string
    appId: string
    sha: string
    delivery: 'sent' | 'failed'
    at: string
    undone: number
}

async function siteAnswers(
    env: FixEnv,
    url: string,
    typed: boolean,
): Promise<boolean | null> {
    if (!typed && !(await isPublic(env.ctx, url))) return null
    const ctx = typed ? env.ctx : { ...env.ctx, fetch: publicFetch(env.ctx) }
    const reply = await request(ctx, url, {
        version: pkg.version,
        configuredHost: new URL(url).hostname,
    })
    if (reply.status !== null) return reply.failure === null
    if (reply.failure?.kind === 'blocked') return null
    const here = await env.ctx
        .fetch(DEFAULT_NETWORK_PROBE, {
            method: 'HEAD',
            signal: AbortSignal.timeout(10_000),
        })
        .then(
            () => true,
            () => false,
        )
    return here ? false : null
}

export async function followFolders(
    env: Pick<FixEnv, 'db' | 'ctx' | 'home'>,
    only?: string,
): Promise<void> {
    const apps = new Map(listApps(env.db).map((app) => [app.id, app]))
    const lagging = env.db
        .query<
            {
                id: string
                appId: string
                merged: string
                reverted: string | null
                place: Place
                note: string
            },
            [string | null, string | null]
        >(
            `SELECT f.id, f.app_id AS appId, f.merged_sha AS merged,
                CASE WHEN c.undone_at IS NULL THEN NULL ELSE (
                    SELECT json_extract(e.detail, '$.revertSha') FROM events e
                    WHERE e.finding_id = f.id AND e.action IN ('reverted', 'reverted_by_watch')
                    ORDER BY e.id DESC LIMIT 1
                ) END AS reverted,
                CASE c.delivery WHEN 'saved' THEN 'saved' ELSE 'sent' END AS place,
                c.delivery_note AS note
             FROM changes c JOIN findings f ON f.id = c.id
             WHERE (f.state = 'merged' OR c.undone_at IS NOT NULL) AND f.merged_sha IS NOT NULL
               AND c.delivery_note IS NOT NULL AND (? IS NULL OR f.app_id = ?)`,
        )
        .all(only ?? null, only ?? null)
    for (const row of lagging) {
        const app = apps.get(row.appId)
        if (!app) continue
        const left = await ownCopyNote(
            env,
            app,
            row.place,
            row.reverted ?? row.merged,
            row.reverted === null ? null : row.merged,
        )
        if (left !== row.note)
            patchChange(env.db, row.id, { deliveryNote: left })
    }
}

export async function followDeliveries(
    env: FixEnv,
    only?: string,
): Promise<void> {
    const now = env.ctx.now()
    const apps = new Map(listApps(env.db).map((app) => [app.id, app]))
    await followFolders(env, only)
    const sent = env.db
        .query<Sent, [string, string | null, string | null]>(
            `SELECT f.id, f.app_id AS appId, f.merged_sha AS sha, c.delivery,
                c.delivery_at AS at, c.undone_at IS NOT NULL AS undone
             FROM changes c JOIN findings f ON f.id = c.id
             WHERE c.delivery IN ('sent', 'failed') AND c.delivery_at >= ?
               AND (f.state = 'merged' OR c.undone_at IS NOT NULL)
               AND (? IS NULL OR f.app_id = ?)`,
        )
        .all(
            new Date(now.getTime() - FOLLOW_MS).toISOString(),
            only ?? null,
            only ?? null,
        )
    const answers = new Map<string, boolean | null>()
    for (const row of sent) {
        const app = apps.get(row.appId)
        const url = app && addressOf(env.db, app)
        const age = now.getTime() - Date.parse(row.at)
        if (!app || !url || age < REBUILD_MS) continue
        const deploy =
            row.undone ? undefined : (
                (await readDeploys(env.ctx, row.appId))[row.id]
            )
        const settle = (
            delivery: 'live' | 'failed',
            failure: Ending | null,
        ): void => {
            if (row.delivery === delivery) return
            patchChange(env.db, row.id, {
                delivery,
                // A change still `sent` may carry why the watch undid it: keep that.
                ...((failure || row.delivery === 'failed') && {
                    failure: failure?.failure ?? null,
                    failureNext: failure?.failureNext ?? null,
                }),
            })
            recordState(env.db, row.id, now)
            if (delivery === 'live')
                env.db
                    .query('UPDATE apps SET picture_at = NULL WHERE id = ?')
                    .run(row.appId)
        }
        if (deploy?.status === 'waiting' || deploy?.status === 'unhealthy')
            continue
        if (deploy?.status === 'late') {
            settle('failed', SITE_LATE)
            continue
        }
        if (!answers.has(url))
            answers.set(url, await siteAnswers(env, url, isTyped(env.db, app)))
        const answer = answers.get(url)
        if (answer) settle('live', null)
        else if (answer === false && age >= SILENT_MS)
            settle('failed', row.undone ? SITE_DOWN_UNDONE : SITE_DOWN)
    }
}
