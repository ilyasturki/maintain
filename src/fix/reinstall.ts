import { rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { Ctx } from '../core/ctx.ts'
import type { FixEnv } from './env.ts'
import { git, gitOut } from './git.ts'
import { installDependencies } from './install.ts'
import { type ProofRun, appFolder, inFolder, runProof, tail } from './proof.ts'

export type LockfileCheck = { ok: boolean; detail: string; durationMs: number }

const MANIFESTS = ['package.json', 'Cargo.toml', 'go.mod', 'pyproject.toml']

const LOCKFILES = [
    'bun.lock',
    'bun.lockb',
    'package-lock.json',
    'pnpm-lock.yaml',
    'yarn.lock',
    'Cargo.lock',
    'go.sum',
    'uv.lock',
    'poetry.lock',
]

type Plan = { refresh: string[]; strict: string[] | null }

function planFor(present: Set<string>): Plan | null {
    if (present.has('package.json')) {
        if (present.has('bun.lock') || present.has('bun.lockb'))
            return {
                refresh: ['bun', 'install'],
                strict: ['bun', 'install', '--frozen-lockfile'],
            }
        if (present.has('pnpm-lock.yaml'))
            return {
                refresh: ['pnpm', 'install'],
                strict: ['pnpm', 'install', '--frozen-lockfile'],
            }
        if (present.has('package-lock.json'))
            return {
                refresh: ['npm', 'install', '--no-audit', '--no-fund'],
                strict: ['npm', 'ci'],
            }
    }
    if (present.has('Cargo.toml') && present.has('Cargo.lock'))
        return {
            refresh: ['cargo', 'metadata', '--format-version', '1'],
            strict: ['cargo', 'metadata', '--format-version', '1', '--locked'],
        }
    if (present.has('go.mod'))
        return { refresh: ['go', 'mod', 'tidy'], strict: null }
    if (present.has('pyproject.toml')) {
        if (present.has('uv.lock'))
            return {
                refresh: ['uv', 'lock'],
                strict: ['uv', 'lock', '--check'],
            }
        if (present.has('poetry.lock'))
            return {
                refresh: ['poetry', 'lock'],
                strict: ['poetry', 'check', '--lock'],
            }
    }
    return null
}

async function changedFiles(env: FixEnv, dir: string): Promise<string[]> {
    const tracked = await gitOut(env, dir, ['diff', '--name-only', 'HEAD'])
    const fresh = await gitOut(env, dir, [
        'ls-files',
        '--others',
        '--exclude-standard',
    ])
    return [...tracked.split('\n'), ...fresh.split('\n')].filter(Boolean)
}

const failed = (run: ProofRun): string => tail(run.output, 6)

export async function refreshAfterAgent(
    env: FixEnv,
    ctx: Ctx,
    dir: string,
    timeoutMs: number,
): Promise<LockfileCheck | null> {
    const changed = await changedFiles(env, dir)
    const touched = changed.filter((file) =>
        [...MANIFESTS, ...LOCKFILES].includes(file.split('/').pop() ?? ''),
    )
    if (touched.length === 0) return null
    const folder = await appFolder(env.ctx, dir)
    const root = join(dir, folder)
    const inside = (name: string): string => join(folder, name)
    const nested = touched.filter((file) => dirname(file) !== (folder || '.'))
    if (nested.length > 0)
        return {
            ok: false,
            detail: `${nested[0]} changed in a subfolder, and the tool only refreshes the install of the repository root`,
            durationMs: 0,
        }
    const started = env.ctx.now().getTime()
    for (const lock of LOCKFILES.filter((name) =>
        changed.includes(inside(name)),
    )) {
        const known = await git(env, dir, [
            'cat-file',
            '-e',
            `HEAD:${inside(lock)}`,
        ])
        if (known.code === 0)
            await gitOut(env, dir, ['checkout', 'HEAD', '--', inside(lock)])
        else rmSync(join(root, lock), { force: true })
    }
    const present = new Set(
        await env.ctx.glob(
            '{package.json,Cargo.toml,Cargo.lock,go.mod,go.sum,pyproject.toml,*lock*}',
            root,
        ),
    )
    const plan = planFor(present)
    if (!plan) {
        const install = await installDependencies(ctx, dir, timeoutMs)
        return {
            ok: install?.ok ?? true,
            detail:
                install && !install.ok ?
                    `installing failed after the change:\n${failed(install)}`
                :   'installed again after the change',
            durationMs: env.ctx.now().getTime() - started,
        }
    }
    const take = (argv: string[]): Promise<ProofRun> =>
        runProof(
            ctx,
            {
                argv: inFolder(folder, argv),
                strength: 'none',
                source: 'detected',
            },
            dir,
            timeoutMs,
        )
    const refreshed = await take(plan.refresh)
    if (!refreshed.ok)
        return {
            ok: false,
            detail: `${plan.refresh.join(' ')} failed after the change:\n${failed(refreshed)}`,
            durationMs: env.ctx.now().getTime() - started,
        }
    if (plan.strict) {
        const strict = await take(plan.strict)
        if (!strict.ok)
            return {
                ok: false,
                detail: `the lockfile and the manifest disagree after ${plan.refresh.join(' ')}:\n${failed(strict)}`,
                durationMs: env.ctx.now().getTime() - started,
            }
    }
    return {
        ok: true,
        detail: `ran ${plan.refresh.join(' ')} in the sandbox after the change; the lockfile it wrote agrees with the manifest`,
        durationMs: env.ctx.now().getTime() - started,
    }
}
