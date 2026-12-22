import { existsSync, rmSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { getChange, patchChange } from '../core/changes.ts'
import type { FixEnv } from './env.ts'
import { git } from './git.ts'
import { deskOf } from './hands.ts'

const patchOf = (home: string, id: string): string =>
    `${deskOf(home, id)}.patch`

export async function saveWork(
    env: FixEnv,
    dir: string,
    base: string,
    id: string,
): Promise<void> {
    const file = patchOf(env.home, id)
    await git(env, dir, ['add', '-A'])
    await git(env, dir, [
        'diff',
        '--cached',
        '--binary',
        `--output=${file}`,
        base,
    ])
    if (existsSync(file) && statSync(file).size === 0) rmSync(file)
}

export async function restoreWork(
    env: FixEnv,
    dir: string,
    id: string,
): Promise<boolean> {
    const file = patchOf(env.home, id)
    if (!existsSync(file)) return false
    const applied = await git(env, dir, ['apply', '--3way', '--index', file])
    if (applied.code !== 0) await git(env, dir, ['reset', '--hard', '-q'])
    return applied.code === 0
}

export function forgetWork(env: FixEnv, id: string): void {
    rmSync(patchOf(env.home, id), { force: true })
    rmSync(deskOf(env.home, id), { recursive: true, force: true })
    if (getChange(env.db, id).resume !== null)
        patchChange(env.db, id, { resume: null })
}

// A crash leaves the agent's work in the clone, on the branch of the change it belongs to.
export async function rescueWork(env: FixEnv, dir: string): Promise<void> {
    if (!existsSync(join(dir, '.git'))) return
    const head = await git(env, dir, ['symbolic-ref', '-q', '--short', 'HEAD'])
    const branch = head.stdout.trim()
    if (!branch.startsWith('maintain/')) return
    const cut = env.db
        .query<{ id: string; base: string }, [string]>(
            `SELECT a.finding_id AS id, a.base_sha AS base FROM attempts a
             JOIN findings f ON f.id = a.finding_id
             WHERE a.branch = ? AND a.how = 'agent' AND a.outcome = 'parked' AND a.base_sha IS NOT NULL
               AND f.state IN ('open', 'queued', 'fixing')
               AND EXISTS (SELECT 1 FROM agent_runs r WHERE r.change_id = a.finding_id AND r.started_at >= a.started_at)
             ORDER BY a.n DESC LIMIT 1`,
        )
        .get(branch)
    if (cut && !existsSync(patchOf(env.home, cut.id)))
        await saveWork(env, dir, cut.base, cut.id)
}
