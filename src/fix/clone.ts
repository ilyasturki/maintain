import { existsSync } from 'node:fs'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { mkdirSync, renameSync, writeFileSync } from '../core/disk.ts'
import { isCopy } from '../core/copies.ts'
import type { ExecResult } from '../core/ctx.ts'
import { discard } from '../core/discard.ts'
import type { Finding } from '../core/finding.ts'
import { safeGit } from '../core/git.ts'
import { INSTALLED } from '../core/outputs.ts'
import { adopt, refreshApp } from '../core/online.ts'
import { type App, listApps } from '../core/registry.ts'
import { ENDINGS } from './endings.ts'
import { FixError, type FixEnv } from './env.ts'
import { forgetOutputs, layTree } from './folder.ts'
import { git, gitOut, readOwnerOut, stillOf, vaultOf } from './git.ts'

export function targetApp(app: App, finding: Finding): App {
    if (finding.detector !== 'ci/update-branch-red') return app
    const branch = (finding.evidence as { branch?: unknown } | null)?.branch
    return typeof branch === 'string' && branch ?
            { ...app, defaultBranch: branch }
        :   app
}

export const SAVED_BRANCH = 'maintain/saved'

export type Prepared = { dir: string; base: string; baseRef: string }

export function workDir(env: FixEnv, app: App): string {
    return join(env.home, 'work', app.id)
}

export function branchFor(kind: string, findingId: string): string {
    const slug = kind
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '')
    return `maintain/${slug || 'fix'}-${findingId.slice(0, 8)}`
}

async function remoteUrl(env: FixEnv, app: App): Promise<string | null> {
    const url = await readOwnerOut(env, app.path, [
        'remote',
        'get-url',
        'origin',
    ])
    if (!url) return null
    return /^[^/]*:/.test(url) ? url : resolve(app.path, url)
}

export async function commitOf(
    env: FixEnv,
    dir: string,
    ref: string,
): Promise<string | null> {
    const found = await git(env, dir, [
        'rev-parse',
        '--verify',
        '-q',
        `${ref}^{commit}`,
    ])
    return found.code === 0 ? found.stdout.trim() : null
}

export const contains = async (
    env: FixEnv,
    dir: string,
    ref: string,
    sha: string,
): Promise<boolean> =>
    (await git(env, dir, ['merge-base', '--is-ancestor', sha, ref])).code === 0

// The owner's own work and the changes saved beside it, together: the same two always give the same commit.
async function withSaved(env: FixEnv, app: App, dir: string): Promise<string> {
    const own = `origin/${app.defaultBranch}`
    const saved = `origin/${SAVED_BRANCH}`
    const [ownSha, savedSha] = [
        await commitOf(env, dir, own),
        await commitOf(env, dir, saved),
    ]
    if (!ownSha || !savedSha || (await contains(env, dir, own, savedSha)))
        return own
    if (await contains(env, dir, saved, ownSha)) return saved
    const merged = await git(env, dir, [
        'merge-tree',
        '--write-tree',
        ownSha,
        savedSha,
    ])
    if (merged.code !== 0)
        throw new FixError(
            `${own} and ${saved} conflict:\n${merged.stdout.trim().slice(0, 400)}`,
            ENDINGS.ownClash,
        )
    const when = await gitOut(env, dir, ['log', '-1', '--format=%ct', ownSha])
    const who = `maintain <maintain@localhost> ${when} +0000`
    const commit = await git(
        env,
        dir,
        ['hash-object', '-t', 'commit', '-w', '--stdin'],
        {
            input: `tree ${merged.stdout.split('\n')[0]}\nparent ${ownSha}\nparent ${savedSha}\nauthor ${who}\ncommitter ${who}\n\nchore: bring the saved changes together\n`,
        },
    )
    if (commit.code !== 0) throw new FixError(commit.stderr.trim())
    return commit.stdout.trim()
}

// Its own place, made and fed by the tool alone: a sign-in the owner's address may hold is never written there.
async function openVault(env: FixEnv, app: App, dir: string): Promise<void> {
    const vault = vaultOf(dir)
    if (existsSync(join(vault, 'config'))) return
    for (const old of [dir, stillOf(dir), vault]) discard(old)
    const making = `${vault}.new`
    discard(making)
    mkdirSync(dirname(vault), { recursive: true })
    const format = await readOwnerOut(env, app.path, [
        'rev-parse',
        '--show-object-format',
    ])
    const made = await safeGit(env.ctx, dirname(vault), [
        'init',
        '-q',
        '--bare',
        '--template=',
        `--object-format=${format ?? 'sha1'}`,
        '-b',
        'none',
        making,
    ])
    if (made.code !== 0)
        throw new FixError(`git init failed: ${made.stderr.trim()}`)
    // The app's own git, in its folder, reads this one through `.git`.
    for (const [key, value] of [
        ['core.bare', 'false'],
        ['core.logAllRefUpdates', 'false'],
        ['gc.auto', '0'],
    ] as const)
        await safeGit(env.ctx, making, ['config', key, value])
    mkdirSync(join(making, 'info'), { recursive: true })
    writeFileSync(join(making, 'info', 'exclude'), `${INSTALLED.join('\n')}\n`)
    renameSync(making, vault)
}

const FETCH = [
    'fetch',
    '-q',
    '--prune',
    '--no-write-fetch-head',
    '--no-recurse-submodules',
    '--update-shallow',
    '--update-head-ok',
    '--',
]

// The app is moved, in place, to the copy of what is online: every later read of `app.path` goes there.
async function lookOnline(
    env: FixEnv,
    app: App,
    look: boolean,
    recent: boolean,
): Promise<void> {
    const stored = () => listApps(env.db).find((a) => a.id === app.id)
    const before = stored()
    const adopted = await adopt(env.db, env.ctx, env.home, app)
    if (!adopted)
        throw new FixError(
            'no copy of what is online could be made',
            ENDINGS.unreachable,
        )
    if (!isCopy(env.home, adopted.path)) return
    const need =
        look || recent ? 'recent'
        : env.pressed ? 'pressed'
        : 'now'
    const problem = await refreshApp(env.db, env.ctx, adopted, need)
    if (!look && problem)
        throw new FixError(
            `the app online is ${problem}`,
            problem === 'gone' || problem === 'empty' ?
                ENDINGS.gone
            :   ENDINGS.unreachable,
        )
    const now = stored()
    if (!now || !before) return
    // A finding may aim at another branch than the app's own: that one is kept.
    if (app.defaultBranch === before.defaultBranch)
        app.defaultBranch = now.defaultBranch
    app.path = now.path
}

// The app as this computer holds it, without looking online: returns its head.
export async function copyHeld(
    env: FixEnv,
    app: App,
    dir: string,
): Promise<string> {
    await openVault(env, app, dir)
    await gitOut(env, dir, [
        ...FETCH,
        app.path,
        '+refs/heads/*:refs/remotes/origin/*',
    ])
    return gitOut(env, dir, [
        'rev-parse',
        '--verify',
        `refs/remotes/origin/${app.defaultBranch}^{commit}`,
    ])
}

// The commit of a change, wherever it is still held: the clone it was made in, the app, or online.
export async function fetchMade(
    env: FixEnv,
    app: App,
    dir: string,
    branch: string,
    sha: string,
): Promise<boolean> {
    await openVault(env, app, dir)
    for (const from of [
        vaultOf(workDir(env, app)),
        app.path,
        await remoteUrl(env, app),
    ]) {
        if (!from) continue
        const ref = `+refs/heads/${branch}:refs/heads/${branch}`
        await git(env, dir, [...FETCH, from, ref])
        if (await commitOf(env, dir, sha)) return true
    }
    return false
}

export async function syncClone(
    env: FixEnv,
    app: App,
    dir = workDir(env, app),
    { look = false, recent = false }: { look?: boolean; recent?: boolean } = {},
): Promise<{ dir: string; baseRef: string }> {
    await lookOnline(env, app, look, recent)
    await openVault(env, app, dir)
    await gitOut(env, dir, [
        ...FETCH,
        app.path,
        '+refs/heads/*:refs/remotes/origin/*',
    ])
    const url = await remoteUrl(env, app)
    if (url) {
        // The copy holds what is online as it was just read.
        const from =
            isCopy(env.home, app.path) ?
                [
                    app.path,
                    '+refs/remotes/origin/*:refs/remotes/upstream/*',
                    '^refs/remotes/origin/HEAD',
                ]
            :   [url, '+refs/heads/*:refs/remotes/upstream/*']
        const fetched = await git(env, dir, [...FETCH, ...from])
        if (fetched.code !== 0 && !look)
            throw new FixError(
                `git fetch upstream failed: ${fetched.stderr.trim().slice(0, 400)}`,
                ENDINGS.unreachable,
            )
        const online = `upstream/${app.defaultBranch}`
        const there = await commitOf(env, dir, online)
        if (!there && !look)
            throw new FixError(
                `${app.defaultBranch} is not online`,
                ENDINGS.gone,
            )
        await packHistory(env, dir)
        return {
            dir,
            baseRef: there ? online : `origin/${app.defaultBranch}`,
        }
    }
    await packHistory(env, dir)
    return { dir, baseRef: await withSaved(env, app, dir) }
}

// The vault has `gc.auto` off, so this is the only repack it ever gets.
async function packHistory(env: FixEnv, dir: string): Promise<void> {
    await git(env, dir, [
        '-c',
        'gc.auto=6700',
        '-c',
        'gc.autoDetach=false',
        'gc',
        '--auto',
        '-q',
    ])
}

// Where a change is sent: the app's address online, or else its folder.
export const addressFor = async (
    env: FixEnv,
    app: App,
    online: boolean,
): Promise<string | null> => (online ? await remoteUrl(env, app) : app.path)

export async function fetchFrom(
    env: FixEnv,
    app: App,
    dir: string,
    online: boolean,
    refs: string[],
): Promise<boolean> {
    const from = await addressFor(env, app, online)
    return (
        from !== null
        && (await git(env, dir, [...FETCH, from, ...refs])).code === 0
    )
}

// Pushing into a checkout runs its hooks, and `core.hooksPath` may name a folder of the app itself.
const NO_HOOKS =
    '--receive-pack=git -c core.hooksPath=/dev/null -c core.fsmonitor=false receive-pack'

export async function push(
    env: FixEnv,
    app: App,
    dir: string,
    online: boolean,
    args: string[],
): Promise<ExecResult> {
    const to = await addressFor(env, app, online)
    if (!to)
        return {
            code: 1,
            stdout: '',
            stderr: 'the app has no address to send to',
            timedOut: false,
        }
    const [flags, refs] = [
        args.filter((arg) => arg.startsWith('--')),
        args.filter((arg) => !arg.startsWith('--')),
    ]
    return await git(env, dir, [
        'push',
        '-q',
        ...(isAbsolute(to) && existsSync(join(to, '.git')) ? [NO_HOOKS] : []),
        ...flags,
        '--',
        to,
        ...refs,
    ])
}

export async function detachAt(
    env: FixEnv,
    dir: string,
    ref: string,
): Promise<void> {
    await gitOut(env, dir, [
        'update-ref',
        '--no-deref',
        'HEAD',
        `${ref}^{commit}`,
    ])
}

export async function startBranch(
    env: FixEnv,
    app: App,
    branch: string,
): Promise<Prepared> {
    const { dir, baseRef } = await syncClone(env, app)
    const base = await commitOf(env, dir, baseRef)
    if (!base)
        throw new FixError(
            `the default branch ${baseRef} does not exist in the clone`,
        )
    forgetOutputs(dir)
    const stale = (
        await gitOut(env, dir, [
            'for-each-ref',
            '--format=%(refname)',
            'refs/heads',
        ])
    )
        .split('\n')
        .filter(Boolean)
    for (const name of stale) await git(env, dir, ['update-ref', '-d', name])
    await gitOut(env, dir, ['update-ref', `refs/heads/${branch}`, base])
    await gitOut(env, dir, ['symbolic-ref', 'HEAD', `refs/heads/${branch}`])
    return { dir, base, baseRef }
}

export async function prepareClone(
    env: FixEnv,
    app: App,
    branch: string,
): Promise<Prepared> {
    const prepared = await startBranch(env, app, branch)
    await layTree(env, prepared.dir, prepared.base, 'all')
    return prepared
}

export async function discardBranch(
    env: FixEnv,
    dir: string,
    branch: string,
    base: string,
): Promise<void> {
    await git(env, dir, ['update-ref', '--no-deref', 'HEAD', base])
    await git(env, dir, ['update-ref', '-d', `refs/heads/${branch}`])
}
