import type { Ctx, ExecResult } from './ctx.ts'

const PASS_ENV = [
    'PATH',
    'HOME',
    'USER',
    'LANG',
    'LC_ALL',
    'LC_CTYPE',
    'TZ',
    'TMPDIR',
    'SSL_CERT_FILE',
    'NIX_SSL_CERT_FILE',
    'GH_TOKEN',
    'GITHUB_TOKEN',
    'GH_HOST',
    'GH_CONFIG_DIR',
    'XDG_CONFIG_HOME',
    'SSH_AUTH_SOCK',
]

const SAFE_CONFIG: [string, string][] = [
    ['core.hooksPath', '/dev/null'],
    ['core.fsmonitor', 'false'],
    ['core.pager', 'cat'],
    ['core.sshCommand', 'ssh'],
    ['core.askPass', ''],
    ['protocol.ext.allow', 'never'],
]

export const GITHUB_HELPER_KEY = 'credential.https://github.com.helper'

const GITHUB_CREDENTIALS: [string, string] = [
    GITHUB_HELPER_KEY,
    '!gh auth git-credential',
]

export function safeGitEnv(
    options: {
        extra?: Record<string, string>
        credentials?: boolean
        source?: Record<string, string | undefined>
    } = {},
): Record<string, string> {
    const source = options.source ?? process.env
    const env: Record<string, string> = {}
    for (const key of PASS_ENV) {
        const value = source[key]
        if (value !== undefined) env[key] = value
    }
    const config =
        options.credentials ? [...SAFE_CONFIG, GITHUB_CREDENTIALS] : SAFE_CONFIG
    env.GIT_CONFIG_COUNT = String(config.length)
    for (const [index, [key, value]] of config.entries()) {
        env[`GIT_CONFIG_KEY_${index}`] = key
        env[`GIT_CONFIG_VALUE_${index}`] = value
    }
    env.GIT_CONFIG_NOSYSTEM = '1'
    env.GIT_CONFIG_GLOBAL = '/dev/null'
    env.GIT_TERMINAL_PROMPT = '0'
    env.GIT_PAGER = 'cat'
    return { ...env, ...options.extra }
}

export function safeGit(
    ctx: Ctx,
    cwd: string,
    args: readonly string[],
    options: {
        input?: string | Uint8Array
        timeoutMs?: number
        extra?: Record<string, string>
        credentials?: boolean
    } = {},
): Promise<ExecResult> {
    return ctx.exec('git', args, {
        cwd,
        env: safeGitEnv(options),
        cleanEnv: true,
        input: options.input,
        timeoutMs: options.timeoutMs ?? 30_000,
    })
}

export async function safeGitOut(
    ctx: Ctx,
    cwd: string,
    args: readonly string[],
    timeoutMs = 30_000,
): Promise<string | null> {
    try {
        const result = await safeGit(ctx, cwd, args, { timeoutMs })
        return result.code === 0 ? result.stdout.trim() : null
    } catch {
        return null
    }
}
