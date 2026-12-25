import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import type { SeedSpec } from './seed.ts'

export { fakeCtx, type FakeCtx, type FakeCtxOptions } from '../src/core/ctx.ts'
export type { SeedSpec } from './seed.ts'

export const GIT_ENV = {
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_SYSTEM: '/dev/null',
    GIT_AUTHOR_NAME: 'Test',
    GIT_AUTHOR_EMAIL: 'test@example.org',
    GIT_COMMITTER_NAME: 'Test',
    GIT_COMMITTER_EMAIL: 'test@example.org',
}

export function git(cwd: string, ...args: string[]): string {
    const result = spawnSync('git', args, {
        cwd,
        encoding: 'utf8',
        env: { ...process.env, ...GIT_ENV },
    })
    if (result.status !== 0)
        throw new Error(
            `git ${args.join(' ')} failed in ${cwd}: ${result.stderr}`,
        )
    return result.stdout.trim()
}

export type Home = {
    path: string
    env: Record<string, string>
    cleanup(): void
}

export function makeHome(): Home {
    const path = mkdtempSync(join(tmpdir(), 'maintain-home-'))
    return {
        path,
        env: {
            MAINTAIN_HOME: join(path, 'state'),
            XDG_CONFIG_HOME: join(path, 'config'),
            XDG_STATE_HOME: join(path, 'xdg-state'),
            MAINTAIN_FAKE_MACHINE: '1',
            GH_TELEMETRY: 'false',
        },
        cleanup: () =>
            rmSync(path, {
                recursive: true,
                force: true,
                maxRetries: 20,
                retryDelay: 100,
            }),
    }
}

export type RepoSpec = {
    files?: Record<string, string | Uint8Array>
    commits?: { message: string; files: Record<string, string> }[]
    remote?: boolean
    name?: string
    parent?: string
}

export type Repo = {
    path: string
    remotePath: string | null
    write(file: string, content: string | Uint8Array): void
    commit(message: string, files?: Record<string, string | Uint8Array>): string
    git(...args: string[]): string
    cleanup(): void
}

export function makeRepo(spec: RepoSpec = {}): Repo {
    const root = spec.parent ?? mkdtempSync(join(tmpdir(), 'maintain-repo-'))
    const path = join(root, spec.name ?? 'work')
    mkdirSync(path, { recursive: true })
    git(path, 'init', '-q', '-b', 'main')
    const write = (file: string, content: string | Uint8Array): void => {
        const target = join(path, file)
        mkdirSync(dirname(target), { recursive: true })
        writeFileSync(target, content)
    }
    const commit = (
        message: string,
        files: Record<string, string | Uint8Array> = {},
    ): string => {
        for (const [file, content] of Object.entries(files))
            write(file, content)
        git(path, 'add', '-A')
        git(path, 'commit', '-q', '--allow-empty', '-m', message)
        return git(path, 'rev-parse', 'HEAD')
    }
    commit('chore: initial commit', spec.files ?? {})
    for (const next of spec.commits ?? []) commit(next.message, next.files)
    let remotePath: string | null = null
    if (spec.remote) {
        remotePath = join(root, 'origin.git')
        git(root, 'init', '-q', '--bare', '-b', 'main', remotePath)
        git(path, 'remote', 'add', 'origin', remotePath)
        git(path, 'push', '-q', '-u', 'origin', 'main')
        git(path, 'remote', 'set-head', 'origin', 'main')
    }
    return {
        path,
        remotePath,
        write,
        commit,
        git: (...args) => git(path, ...args),
        cleanup: () => rmSync(root, { recursive: true, force: true }),
    }
}

// Runs in a bun child process, so a node-run spec (Playwright) can seed the database too.
export function seed(home: Home, spec: SeedSpec): string[] {
    const result = spawnSync('bun', [resolve(import.meta.dirname, 'seed.ts')], {
        input: JSON.stringify(spec),
        encoding: 'utf8',
        env: { ...process.env, ...home.env },
    })
    if (result.status !== 0) throw new Error(`seed failed: ${result.stderr}`)
    return JSON.parse(result.stdout) as string[]
}

// Started from its source it is a dry run unless told otherwise; with --dry-run it prints a plan.
const live = (args: string[]): string[] =>
    args.includes('--dry-run') ? [] : ['--live']

export type Cli = { code: number; stdout: string; stderr: string }

export function cli(home: Home, args: string[]): Cli {
    const result = spawnSync(
        'bun',
        [resolve(import.meta.dirname, '../src/cli.ts'), ...args, ...live(args)],
        {
            encoding: 'utf8',
            env: { ...process.env, ...home.env, ...GIT_ENV },
        },
    )
    return {
        code: result.status ?? 1,
        stdout: result.stdout,
        stderr: result.stderr,
    }
}

export function holdDaemon(home: string): void {
    mkdirSync(home, { recursive: true })
    writeFileSync(
        join(home, 'daemon.lock'),
        JSON.stringify({
            pid: process.pid,
            startedAt: new Date().toISOString(),
        }),
    )
}

export function holdWork(home: string, appId: string): void {
    mkdirSync(join(home, 'work'), { recursive: true })
    writeFileSync(
        join(home, 'work', `${appId}.lock`),
        JSON.stringify({
            pid: process.pid,
            startedAt: new Date().toISOString(),
            procStart: null,
        }),
    )
}
