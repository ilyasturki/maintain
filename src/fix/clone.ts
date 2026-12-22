import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { isCopy, refreshCopy } from '../core/copies.ts'
import type { Finding } from '../core/finding.ts'
import type { App } from '../core/registry.ts'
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
    let baseRef = `origin/${app.defaultBranch}`
    if (app.remote) {
        const url = await readOwnerOut(env, app.path, [
            'remote',
            'get-url',
            'origin',
        ])
        if (url) {
            const have = await git(env, dir, ['remote', 'get-url', 'upstream'])
            if (have.code !== 0)
                await gitOut(env, dir, ['remote', 'add', 'upstream', url])
            else if (have.stdout.trim() !== url)
                await gitOut(env, dir, ['remote', 'set-url', 'upstream', url])
            snapshotConfig(dir)
            await gitOut(env, dir, ['fetch', '-q', '--prune', 'upstream'])
            baseRef = `upstream/${app.defaultBranch}`
        }
    }
    return { dir, baseRef }
}

export async function prepareClone(
    env: FixEnv,
    app: App,
    branch: string,
): Promise<Prepared> {
    const { dir, baseRef } = await syncClone(env, app)
    const base = (
        await git(env, dir, [
            'rev-parse',
            '--verify',
            '-q',
            `${baseRef}^{commit}`,
        ])
    ).stdout.trim()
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
