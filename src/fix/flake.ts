import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { renameSync, rmSync, writeFileSync } from '../core/disk.ts'
import { ownerFix } from '../core/policy.ts'
import type { App } from '../core/registry.ts'
import type { FixEnv } from './env.ts'
import { stillOf } from './git.ts'
import { cloneCtx } from './sandbox.ts'
import { flakePlace } from './view.ts'

const PREPARE_MS = 30 * 60_000

// Linux refuses to start a program with a longer one.
const LONGEST_VALUE = 128_000

const OWN_VARIABLES = new Set([
    'BASHOPTS',
    'BUN_BE_BUN',
    'CI',
    'HOME',
    'NIX_BUILD_TOP',
    'NIX_ENFORCE_PURITY',
    'NIX_LOG_FD',
    'NIX_REMOTE',
    'NIX_SSL_CERT_FILE',
    'PPID',
    'PWD',
    'SHELL',
    'SHELLOPTS',
    'SSL_CERT_FILE',
    'TEMP',
    'TEMPDIR',
    'TERM',
    'TMP',
    'TMPDIR',
    'TZ',
    'UID',
])

function exported(json: string): Record<string, string> {
    const { variables } = JSON.parse(json) as {
        variables: Record<string, { type: string; value: unknown }>
    }
    return Object.fromEntries(
        Object.entries(variables)
            .filter(
                ([name, { type, value }]) =>
                    type === 'exported'
                    && typeof value === 'string'
                    && name.length + Buffer.byteLength(value) < LONGEST_VALUE
                    && /^\w+$/.test(name)
                    && !OWN_VARIABLES.has(name)
                    && !/_proxy$/i.test(name),
            )
            .map(([name, { value }]) => [name, value as string]),
    )
}

// What the owner asked for in their own settings: the tools the app's flake.nix names, made before its code runs.
export async function prepareFlake(
    env: FixEnv,
    app: App,
    dir: string,
    sandbox: boolean,
): Promise<void> {
    const { file, scratch } = flakePlace(env.home, dir)
    const still = stillOf(dir)
    const { flakeApps } = await ownerFix(env.ctx, env.configDir)
    const drop = (why?: string): void => {
        rmSync(file, { force: true })
        if (why !== undefined)
            env.ctx.log(
                'warn',
                `${app.id}: the tools of its flake.nix could not be prepared, so those of this computer are used: ${why.trim().slice(-400)}`,
            )
    }
    if (
        !sandbox
        || !flakeApps?.includes(app.id)
        || !existsSync(join(still, 'flake.nix'))
    )
        return drop()
    const made = await cloneCtx(env, {
        network: true,
        sandbox,
        handling: 'read',
        scratch,
    }).exec(
        'nix',
        ['print-dev-env', '--json', '--no-write-lock-file', 'path:.'],
        { cwd: still, timeoutMs: PREPARE_MS, group: true },
    )
    if (made.code !== 0) return drop(made.stderr)
    writeFileSync(`${file}.new`, JSON.stringify(exported(made.stdout)))
    renameSync(`${file}.new`, file)
    const tried = await cloneCtx(env, { network: false, sandbox })
        .exec('true', [], { cwd: dir })
        .catch((error: Error) => ({ code: null, stderr: error.message }))
    if (tried.code !== 0) drop(tried.stderr)
}
