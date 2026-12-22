import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { isCopy, refreshCopy } from '../core/copies.ts'
import type { Finding } from '../core/finding.ts'
import { outputPatterns } from '../core/outputs.ts'
import type { App } from '../core/registry.ts'
import { ENDINGS } from './endings.ts'
import { FixError, type FixEnv } from './env.ts'
import { git, gitOut, readOwnerOut } from './git.ts'
import { snapshotConfig } from './gitconfig.ts'

export function targetApp(app: App, finding: Finding): App {
    if (finding.detector !== 'ci/update-branch-red') return app
    const branch = (finding.evidence as { branch?: unknown } | null)?.branch
    return typeof branch === 'string' && branch ?
            { ...app, defaultBranch: branch }
        :   app
}

const INSTALLED = 'node_modules/\n.venv/\n__pycache__/\n.pytest_cache/\n'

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

// What installing or building writes there is never part of a change, with or without a .gitignore.
async function excludeOutputs(env: FixEnv, dir: string): Promise<void> {
    const tracked = (await gitOut(env, dir, ['ls-files', '-z'])).split('\0')
    mkdirSync(join(dir, '.git', 'info'), { recursive: true })
    writeFileSync(
        join(dir, '.git', 'info', 'exclude'),
        `${outputPatterns(tracked.filter(Boolean)).join('\n')}\n`,
    )
}

export async function syncClone(
    env: FixEnv,
    app: App,
    dir = workDir(env, app),
): Promise<{ dir: string; baseRef: string }> {
    if (isCopy(env.home, app.path)) await refreshCopy(env.ctx, app)
    if (!existsSync(join(dir, '.git'))) {
        mkdirSync(dirname(dir), { recursive: true })
        await gitOut(env, dirname(dir), ['clone', '-q', '--', app.path, dir])
        snapshotConfig(dir)
    } else {
        await gitOut(env, dir, ['fetch', '-q', '--prune', 'origin'])
    }
    const url = await remoteUrl(env, app)
    const have = await git(env, dir, ['remote', 'get-url', 'upstream'])
    if (url) {
        if (have.code !== 0)
            await gitOut(env, dir, ['remote', 'add', 'upstream', url])
        else if (have.stdout.trim() !== url)
            await gitOut(env, dir, ['remote', 'set-url', 'upstream', url])
        snapshotConfig(dir)
        const fetched = await git(env, dir, [
            'fetch',
            '-q',
            '--prune',
            'upstream',
        ])
        if (fetched.code !== 0)
            throw new FixError(
                `git fetch upstream failed: ${fetched.stderr.trim().slice(0, 400)}`,
                ENDINGS.unreachable,
            )
        const online = `upstream/${app.defaultBranch}`
        if (await commitOf(env, dir, online)) {
            await excludeOutputs(env, dir)
            return { dir, baseRef: online }
        }
    } else if (have.code === 0) {
        await gitOut(env, dir, ['remote', 'remove', 'upstream'])
        snapshotConfig(dir)
    }
    await excludeOutputs(env, dir)
    return { dir, baseRef: await withSaved(env, app, dir) }
}

export async function prepareClone(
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
    await git(env, dir, ['reset', '--hard', '-q'])
    await git(env, dir, ['clean', '-fdxq'])
    mkdirSync(join(dir, '.git', 'info'), { recursive: true })
    writeFileSync(join(dir, '.git', 'info', 'exclude'), INSTALLED)
    await gitOut(env, dir, ['checkout', '-q', '--detach', base])
    const stale = (
        await gitOut(env, dir, [
            'for-each-ref',
            '--format=%(refname:short)',
            'refs/heads/maintain',
        ])
    )
        .split('\n')
        .filter(Boolean)
    for (const name of stale) await git(env, dir, ['branch', '-D', name])
    await gitOut(env, dir, ['checkout', '-q', '-b', branch, base])
    await excludeOutputs(env, dir)
    return { dir, base, baseRef }
}

export async function discardBranch(
    env: FixEnv,
    dir: string,
    branch: string,
    base: string,
): Promise<void> {
    await git(env, dir, ['reset', '--hard', '-q'])
    await git(env, dir, ['clean', '-fdxq'])
    await git(env, dir, ['checkout', '-q', '--detach', base])
    await git(env, dir, ['branch', '-D', branch])
}
