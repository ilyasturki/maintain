import type { App } from '../core/registry.ts'
import type { FixEnv } from './env.ts'
import { layTree } from './folder.ts'
import { stillOf } from './git.ts'
import { type Installed, installDependencies } from './install.ts'
import { cloneCtx, sandboxActive } from './sandbox.ts'

export const cleanOf = (dir: string): string => `${dir}.clean`

export type Clean = { at: string; install: Installed | null }

// The commit and nothing else, installed as it would be anywhere: what was left out of it is missing here.
export async function layClean(
    env: FixEnv,
    app: Pick<App, 'stacks'>,
    dir: string,
    ref: string,
    timeoutMs: number,
): Promise<Clean> {
    const at = cleanOf(dir)
    await layTree(env, dir, ref, 'all', at)
    const ctx = cloneCtx(env, {
        network: true,
        sandbox: await sandboxActive(env),
        copyOf: dir,
    })
    const install = await installDependencies(
        ctx,
        at,
        timeoutMs,
        app.stacks,
        stillOf(dir),
    )
    return { at, install }
}
