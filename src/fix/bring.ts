import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { isCopy } from '../core/copies.ts'
import type { Ctx, ExecResult } from '../core/ctx.ts'
import type { Db } from '../core/db.ts'
import { TransitionError } from '../core/finding.ts'
import { safeGit } from '../core/git.ts'
import { onlineState, refreshApp } from '../core/online.ts'
import { type App, ownFolder, requireApp } from '../core/registry.ts'
import { SAVED_BRANCH } from './clone.ts'

type Env = { db: Db; ctx: Ctx; home: string }

export type Hindrance =
    'unsaved' | 'in-the-way' | 'elsewhere' | 'own-work' | 'filters'

// The folder of this computer lacks `tip`; `hindrance` is null when adding it there loses nothing.
export type Lagging = {
    folder: string
    tip: string
    hindrance: Hindrance | null
}

const inFolder = (
    ctx: Ctx,
    folder: string,
    args: string[],
): Promise<ExecResult> => safeGit(ctx, folder, ['--no-optional-locks', ...args])

export async function laggingOf(env: Env, app: App): Promise<Lagging | null> {
    const { ctx } = env
    const copied = isCopy(env.home, app.path)
    const folder = copied ? ownFolder(env.db, app.id) : app.path
    if (!folder || !existsSync(folder)) return null
    if (copied && onlineState(env.db, app.id)?.problem) return null
    const ask = (args: string[], at = folder) => inFolder(ctx, at, args)
    const commit = async (ref: string, at = folder): Promise<string | null> => {
        const found = await ask(
            ['rev-parse', '--verify', '-q', `${ref}^{commit}`],
            at,
        )
        return found.code === 0 ? found.stdout.trim() : null
    }
    const main = `refs/heads/${app.defaultBranch}`
    const tip = await commit(
        copied ?
            `refs/remotes/origin/${app.defaultBranch}`
        :   `refs/heads/${SAVED_BRANCH}`,
        app.path,
    )
    if (!tip) return null
    const holds = async (from: string, to: string, at = folder) =>
        (await ask(['merge-base', '--is-ancestor', from, to], at)).code === 0
    if (await holds(tip, main)) return null
    const inside = await ask(['rev-parse', '--is-inside-work-tree'])
    if (inside.stdout.trim() !== 'true') return null
    const hindered = async (): Promise<Hindrance | null> => {
        const own = await commit(main)
        if (own && !(await holds(own, tip, app.path))) return 'own-work'
        const head = await ask(['symbolic-ref', '-q', 'HEAD'])
        if (!own || head.stdout.trim() !== main) return 'elsewhere'
        // A filter is a program of the folder's own, and the owner's settings that name it are not read here.
        const filters = [
            await ask(['config', '--get-regexp', '^filter\\.']),
            ...(await Promise.all(
                [own, tip].map((sha) =>
                    ask(
                        [
                            'grep',
                            '-q',
                            'filter=',
                            sha,
                            '--',
                            ':(glob)**/.gitattributes',
                        ],
                        app.path,
                    ),
                ),
            )),
        ]
        if (filters.some(({ code }) => code !== 1)) return 'filters'
        const changed = await ask([
            'status',
            '--porcelain',
            '--untracked-files=no',
            '--ignore-submodules=all',
        ])
        if (changed.code !== 0 || changed.stdout.trim()) return 'unsaved'
        const added = await ask(
            ['diff', '--name-only', '-z', '--diff-filter=A', own, tip],
            app.path,
        )
        return (
                added.stdout
                    .split('\0')
                    .some((name) => name && existsSync(join(folder, name)))
            ) ?
                'in-the-way'
            :   null
    }
    return { folder, tip, hindrance: await hindered() }
}

export const HINDERED: Record<Hindrance, string> = {
    unsaved: 'Files there are being changed, so adding them could lose work.',
    'in-the-way':
        'Files there that were never saved would be replaced, so it is left alone.',
    elsewhere: 'It is open on another version of the app, so it is left alone.',
    'own-work':
        'It has work of its own that is not online yet, so the two have to be put together.',
    filters:
        'It keeps some files in a way only your own tools handle, so it is left alone.',
}

export const wordsFor = (app: App, home: string): string =>
    isCopy(home, app.path) ?
        `Bring this folder up to date with ${app.defaultBranch} on origin. Keep all the work that is here, saved or not, and ask me before anything could be lost.`
    :   `Bring the branch ${SAVED_BRANCH} of this folder into ${app.defaultBranch}. Keep all the work that is here, saved or not, and ask me before anything could be lost.`

export async function bringHome(env: Env, found: App): Promise<void> {
    const { ctx, db } = env
    const copied = isCopy(env.home, found.path)
    if (copied && (await refreshApp(db, ctx, found, 'pressed')))
        throw new TransitionError(
            'Your app online could not be reached, so the folder was left as it was. Try again in a moment',
        )
    const app = requireApp(db, found.id)
    const lagging = await laggingOf(env, app)
    if (!lagging) return
    const { folder, tip, hindrance } = lagging
    if (hindrance)
        throw new TransitionError(
            `The folder was left as it was. ${HINDERED[hindrance].replace(/\.$/, '')}`,
        )
    const change = (args: string[]): Promise<ExecResult> =>
        safeGit(
            ctx,
            folder,
            [
                ...[
                    'gc.auto=0',
                    'maintenance.auto=false',
                    'submodule.recurse=false',
                    'merge.autoStash=false',
                    `branch.${app.defaultBranch}.mergeOptions=`,
                ].flatMap((setting) => ['-c', setting]),
                ...args,
            ],
            { timeoutMs: 120_000 },
        )
    if (copied) {
        const seen = `refs/remotes/origin/${app.defaultBranch}`
        const fetched = await change([
            'fetch',
            '-q',
            '--no-tags',
            '--no-recurse-submodules',
            '--no-write-fetch-head',
            app.path,
            `+${seen}:${seen}`,
        ])
        if (fetched.code !== 0)
            throw new Error(`git fetch failed: ${fetched.stderr.trim()}`)
    }
    const moved = await change([
        'merge',
        '-q',
        '--ff-only',
        '--no-overwrite-ignore',
        tip,
    ])
    if (moved.code === 0) return
    ctx.log('warn', `${app.id}: its folder kept as it was: ${moved.stderr}`)
    throw new TransitionError(
        'The folder was left as it was: something changed there in the meantime. Try again in a moment',
    )
}
