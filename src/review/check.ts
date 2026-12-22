import { randomUUID } from 'node:crypto'
import { CI_ENV, type FixEnv } from '../fix/env.ts'
import { cloneCtx, sandboxActive } from '../fix/sandbox.ts'
import type { Check } from './types.ts'

const BUG_SEEN = 3
const UNWRITTEN = 97
const WRITE_AND_RUN = `cat > "$1" || exit ${UNWRITTEN}
"$2" "$1" < /dev/null
code=$?
find "$1" -delete
exit "$code"`
const TIMEOUT_MS = 60_000
const EXTENSION: Record<Check['runtime'], string> = {
    bun: 'ts',
    node: 'mjs',
    python3: 'py',
}

export type CheckResult = 'seen' | 'absent' | 'broken' | 'not-run'

// The script is the AI's: allowUnsandboxed covers the app's own code, never this.
export async function runCheck(
    env: FixEnv,
    dir: string,
    check: Check,
): Promise<CheckResult> {
    if (!(await sandboxActive(env))) return 'not-run'
    const name = `./.bug-check-${randomUUID().slice(0, 8)}.${EXTENSION[check.runtime]}`
    const run = await cloneCtx(env, { network: false, sandbox: true }).exec(
        'sh',
        ['-c', WRITE_AND_RUN, 'sh', name, check.runtime],
        {
            cwd: dir,
            env: CI_ENV,
            input: check.script,
            timeoutMs: TIMEOUT_MS,
            group: true,
        },
    )
    if (run.timedOut) return 'broken'
    if (run.code === UNWRITTEN) return 'not-run'
    if (run.code === BUG_SEEN) return 'seen'
    return run.code === 0 ? 'absent' : 'broken'
}
