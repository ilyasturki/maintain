import { rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { CI_ENV, type FixEnv } from '../fix/env.ts'
import { cloneCtx, sandboxActive, sandboxRefusal } from '../fix/sandbox.ts'
import type { Check } from './types.ts'

const BUG_SEEN = 3
const TIMEOUT_MS = 60_000
const EXTENSION: Record<Check['runtime'], string> = {
    bun: 'ts',
    node: 'mjs',
    python3: 'py',
}

export type CheckResult = 'seen' | 'absent' | 'broken' | 'not-run'

// The script is the AI's: it gets the same sandbox as the app's own code, without network.
export async function runCheck(
    env: FixEnv,
    dir: string,
    check: Check,
): Promise<CheckResult> {
    if (await sandboxRefusal(env)) return 'not-run'
    const path = join(dir, `.bug-check.${EXTENSION[check.runtime]}`)
    try {
        // Exclusive, so a link planted by the app is never written through.
        await writeFile(path, check.script, { flag: 'wx' })
    } catch {
        return 'not-run'
    }
    try {
        const sandbox = await sandboxActive(env)
        const run = await cloneCtx(env, { network: false, sandbox }).exec(
            check.runtime,
            [path],
            { cwd: dir, env: CI_ENV, timeoutMs: TIMEOUT_MS, group: true },
        )
        if (run.timedOut) return 'broken'
        if (run.code === BUG_SEEN) return 'seen'
        return run.code === 0 ? 'absent' : 'broken'
    } finally {
        await rm(path, { force: true })
    }
}
