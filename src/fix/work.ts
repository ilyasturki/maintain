import { existsSync, statSync } from 'node:fs'
import { rmSync } from '../core/disk.ts'
import { getChange, patchChange } from '../core/changes.ts'
import { getMeta, setMeta } from '../core/meta.ts'
import { FixError, type FixEnv } from './env.ts'
import {
    addAuthored,
    checkTree,
    layTree,
    takeTree,
    withIndex,
} from './folder.ts'
import { git, gitOut, vaultOf } from './git.ts'
import { deskOf } from './hands.ts'

const patchOf = (home: string, id: string): string =>
    `${deskOf(home, id)}.patch`

const asksKey = (id: string): string => `work_asks:${id}`

// Why the work so far waits for a yes: whoever goes on with it may answer for the rest alone.
export const workAsks = (env: FixEnv, id: string): string | null =>
    getMeta(env.db, asksKey(id))

export const keepWorkAsks = (env: FixEnv, id: string, asks: string): void =>
    setMeta(env.db, asksKey(id), asks)

export async function saveWork(
    env: FixEnv,
    dir: string,
    base: string,
    id: string,
): Promise<void> {
    const file = patchOf(env.home, id)
    const tree = await takeTree(env, dir, base)
    await gitOut(env, dir, ['diff', '--binary', `--output=${file}`, base, tree])
    if (existsSync(file) && statSync(file).size === 0) rmSync(file)
}

export async function restoreWork(
    env: FixEnv,
    dir: string,
    base: string,
    id: string,
): Promise<boolean> {
    const file = patchOf(env.home, id)
    if (!existsSync(file)) return false
    try {
        const tree = await withIndex(env, dir, async (indexed) => {
            await indexed(['read-tree', base])
            await indexed(['apply', '--3way', '--cached', file])
            return await indexed(['write-tree'])
        })
        await checkTree(env, dir, base, tree)
        await layTree(env, dir, tree, 'keep-ignored')
        const added = await gitOut(env, dir, [
            'diff',
            '--name-only',
            '--no-renames',
            '--diff-filter=A',
            '-z',
            base,
            tree,
        ])
        addAuthored(dir, added.split('\0').filter(Boolean))
        return true
    } catch (error) {
        if (error instanceof FixError) return false
        throw error
    }
}

export function forgetWork(env: FixEnv, id: string): void {
    rmSync(patchOf(env.home, id), { force: true })
    rmSync(deskOf(env.home, id), { recursive: true, force: true })
    setMeta(env.db, asksKey(id), null)
    if (getChange(env.db, id).resume !== null)
        patchChange(env.db, id, { resume: null })
}

// A crash leaves the agent's work in the clone, on the branch of the change it belongs to.
export async function rescueWork(env: FixEnv, dir: string): Promise<void> {
    if (!existsSync(dir) || !existsSync(vaultOf(dir))) return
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
