import { join } from 'node:path'
import type { Ctx } from '../../core/ctx.ts'
import { parseRepoConfig, type SecurityConfig } from '../../core/policy.ts'
import type { App } from '../../core/registry.ts'
import { isTestPath } from './secret-rules.ts'

export async function securityConfig(
    ctx: Ctx,
    app: App,
): Promise<SecurityConfig> {
    const file = join(app.path, '.maintain.toml')
    const text = await ctx.readFile(file)
    return text === null ?
            { allow: [], history: false }
        :   parseRepoConfig(file, text).security
}

export function isAllowed(path: string, allow: readonly string[]): boolean {
    return allow.some((pattern) => new Bun.Glob(pattern).match(path))
}

export const FIXTURE_GLOBS = [
    '**/fixtures/**',
    '**/__fixtures__/**',
    '**/testdata/**',
    '**/*.test.*',
    '**/*.spec.*',
    '**/tests/**/*.key',
    '**/tests/**/*.pem',
    '**/*test*.nix',
    'nix/**/*test*',
]

export function isFixture(path: string, config: SecurityConfig): boolean {
    return config.fixtures ?
            isAllowed(path, config.fixtures)
        :   isTestPath(path) || isAllowed(path, FIXTURE_GLOBS)
}

export const allowLine = (path: string): string =>
    `allow = [${JSON.stringify(path)}]`

export async function trackedFiles(ctx: Ctx, app: App): Promise<string[]> {
    const result = await ctx.exec('git', ['ls-files', '-z'], {
        cwd: app.path,
        timeoutMs: 15_000,
    })
    if (result.code !== 0)
        throw new Error(`git ls-files failed: ${result.stderr.trim()}`)
    return result.stdout.split('\0').filter(Boolean).toSorted()
}

export function basename(path: string): string {
    return path.slice(path.lastIndexOf('/') + 1)
}

export const notInstalled = (tool: string): string =>
    `${tool} could not run (Executable not found in $PATH: "${tool}"): install it or enter the nix dev shell`

export async function run(
    ctx: Ctx,
    tool: string,
    args: string[],
    cwd: string,
    timeoutMs = 300_000,
) {
    const result = await ctx.exec(tool, args, { cwd, timeoutMs })
    if (result.missing) throw new Error(notInstalled(tool))
    if (result.timedOut) throw new Error(`${tool} timed out`)
    return result
}
