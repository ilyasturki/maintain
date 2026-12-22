import { join } from 'node:path'
import type { Ctx, ExecOptions, ExecResult } from './ctx.ts'
import { ConfigError } from './errors.ts'
import { GITHUB_HELPER_KEY } from './git.ts'
import { rememberSecret } from './scrub.ts'
import { isTable, parseToml } from './toml.ts'

const TOKEN_VAR = 'MAINTAIN_GIT_TOKEN'
const TOKEN_HELPER = `!f() { test "$1" = get && printf 'username=x-access-token\\npassword=%s\\n' "$${TOKEN_VAR}"; }; f`
const PLAIN_TOKEN_MS = 5 * 60_000
const EARLY_MS = 60_000

type Source = { file: string } | { command: string }

async function sourceOf(
    ctx: Ctx,
    configDir: string,
    env: Record<string, string | undefined>,
): Promise<Source | null> {
    if (env.MAINTAIN_GIT_TOKEN_FILE)
        return { file: env.MAINTAIN_GIT_TOKEN_FILE }
    if (env.MAINTAIN_GIT_TOKEN_COMMAND)
        return { command: env.MAINTAIN_GIT_TOKEN_COMMAND }
    const file = join(configDir, 'config.toml')
    const text = await ctx.readFile(file)
    if (text === null) return null
    const table = parseToml(file, text).git
    if (!isTable(table)) return null
    if (typeof table.tokenFile === 'string') return { file: table.tokenFile }
    if (typeof table.tokenCommand === 'string')
        return { command: table.tokenCommand }
    throw new ConfigError(`${file}: [git] takes tokenFile or tokenCommand`)
}

type Token = { token: string; until: number }

// A command may print the token alone, or JSON {"token", "expires_at"} as GitHub gives it.
function readToken(text: string, now: number): Token {
    const trimmed = text.trim()
    if (!trimmed.startsWith('{'))
        return { token: trimmed, until: now + PLAIN_TOKEN_MS }
    const given = JSON.parse(trimmed) as {
        token?: unknown
        expires_at?: unknown
    }
    const expires = Date.parse(String(given.expires_at))
    return {
        token: typeof given.token === 'string' ? given.token : '',
        until:
            Number.isNaN(expires) ? now + PLAIN_TOKEN_MS : expires - EARLY_MS,
    }
}

function tokenReader(ctx: Ctx, source: Source): () => Promise<string | null> {
    let kept: Token | null = null
    let pending: Promise<Token | null> | null = null
    const ask = async (): Promise<Token | null> => {
        const now = ctx.now().getTime()
        try {
            if ('file' in source) {
                const text = await ctx.readFile(source.file)
                return text === null ? null : (
                        { ...readToken(text, now), until: now }
                    )
            }
            const result = await ctx.exec('sh', ['-c', source.command], {
                timeoutMs: 30_000,
            })
            return result.code === 0 ? readToken(result.stdout, now) : null
        } catch {
            return null
        }
    }
    return async () => {
        if (kept && kept.until > ctx.now().getTime()) return kept.token
        pending ??= ask().finally(() => {
            pending = null
        })
        kept = await pending
        rememberSecret(kept?.token)
        return kept?.token || null
    }
}

function withPairs(
    env: Record<string, string | undefined>,
    pairs: [string, string][],
): Record<string, string | undefined> {
    const out = { ...env }
    let n = Number(out.GIT_CONFIG_COUNT ?? 0)
    for (const [key, value] of pairs) {
        out[`GIT_CONFIG_KEY_${n}`] = key
        out[`GIT_CONFIG_VALUE_${n}`] = value
        n++
    }
    out.GIT_CONFIG_COUNT = String(n)
    return out
}

function helperIndex(opts: ExecOptions | undefined): number | null {
    const env = opts?.env
    for (let i = 0; i < Number(env?.GIT_CONFIG_COUNT ?? 0); i++)
        if (env?.[`GIT_CONFIG_KEY_${i}`] === GITHUB_HELPER_KEY) return i
    return null
}

const scrub = (result: ExecResult, token: string): ExecResult => ({
    ...result,
    stdout: result.stdout.replaceAll(token, '***'),
    stderr: result.stderr.replaceAll(token, '***'),
})

// Git and gh get their sign-in here and nowhere else: a token travels in one child's environment only.
export function withGitAccess(
    ctx: Ctx,
    options: {
        configDir: string
        env: Record<string, string | undefined>
    },
): Ctx {
    let reader: Promise<(() => Promise<string | null>) | null> | null = null
    let own: Promise<[string, string][]> | null = null
    const tokens = () =>
        (reader ??= sourceOf(ctx, options.configDir, options.env).then(
            (source) => (source ? tokenReader(ctx, source) : null),
        ))
    // Git runs without the user's global config here, so their credential helpers are carried over.
    const ownHelpers = () =>
        (own ??= ctx
            .exec(
                'git',
                ['config', '--global', '-z', '--get-regexp', '^credential\\.'],
                { timeoutMs: 10_000 },
            )
            .then((result) =>
                result.stdout.split('\0').flatMap((entry) => {
                    const cut = entry.indexOf('\n')
                    return cut < 0 ?
                            []
                        :   [
                                [entry.slice(0, cut), entry.slice(cut + 1)] as [
                                    string,
                                    string,
                                ],
                            ]
                }),
            ))

    return {
        ...ctx,
        async exec(cmd, args, opts) {
            const index = cmd === 'git' ? helperIndex(opts) : null
            if (cmd !== 'gh' && index === null) return ctx.exec(cmd, args, opts)
            const read = await tokens()
            if (!read)
                return ctx.exec(
                    cmd,
                    args,
                    index === null ? opts : (
                        {
                            ...opts,
                            env: withPairs(opts?.env ?? {}, await ownHelpers()),
                        }
                    ),
                )
            const token = await read()
            if (!token)
                return {
                    code: 1,
                    stdout: '',
                    stderr: 'the git token could not be read from the configured file or command',
                    timedOut: false,
                }
            const env: Record<string, string | undefined> = {
                ...opts?.env,
                ...(index === null ?
                    { GH_TOKEN: token, GITHUB_TOKEN: token }
                :   {
                        [TOKEN_VAR]: token,
                        [`GIT_CONFIG_VALUE_${index}`]: TOKEN_HELPER,
                    }),
            }
            return scrub(await ctx.exec(cmd, args, { ...opts, env }), token)
        },
    }
}
