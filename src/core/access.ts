import { join } from 'node:path'
import type { Ctx, ExecOptions, ExecResult } from './ctx.ts'
import { ConfigError } from './errors.ts'
import { GITHUB_HELPER_KEY } from './git.ts'
import { type GithubApp, askGithub, readGithubApp } from './github-app.ts'
import { rememberSecret } from './scrub.ts'
import { isTable, parseToml } from './toml.ts'

const TOKEN_VAR = 'MAINTAIN_GIT_TOKEN'
const TOKEN_HELPER = `!f() { test "$1" = get && printf 'username=x-access-token\\npassword=%s\\n' "$${TOKEN_VAR}"; }; f`
// Over https, where it finds no sign-in, rather than with an SSH key of the computer.
const NO_GITHUB_KEY = ['git@github.com:', 'ssh://git@github.com/'].map(
    (from): [string, string] => ['url.https://github.com/.insteadOf', from],
)
const PLAIN_TOKEN_MS = 5 * 60_000
const EARLY_MS = 60_000

const UNREADABLE =
    'the git token could not be read from the configured file or command'
const APP_REFUSED =
    'not logged in: GitHub no longer lets its App in, so connect GitHub again'
const NO_ANSWER = 'GitHub did not answer when its App asked for a token'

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

type Given = { token: string } | { error: string }
type Reader = { read(): Promise<Given>; forget(): void }

async function appToken(ctx: Ctx, app: GithubApp): Promise<Token | string> {
    const answer = await askGithub(
        ctx,
        app,
        `app/installations/${app.installationId}/access_tokens`,
        'POST',
    )
    if (!answer) return NO_ANSWER
    if (answer.status !== 201) return APP_REFUSED
    return readToken(JSON.stringify(answer.body), ctx.now().getTime())
}

function tokenReader(ctx: Ctx, source: Source | GithubApp): Reader {
    let kept: Token | string = UNREADABLE
    let pending: Promise<Token | string> | null = null
    const ask = async (): Promise<Token | string> => {
        const now = ctx.now().getTime()
        try {
            if ('appId' in source) return await appToken(ctx, source)
            if ('file' in source) {
                const text = await ctx.readFile(source.file)
                return text === null ? UNREADABLE : (
                        { ...readToken(text, now), until: now }
                    )
            }
            const result = await ctx.exec('sh', ['-c', source.command], {
                timeoutMs: 30_000,
            })
            return result.code === 0 ?
                    readToken(result.stdout, now)
                :   UNREADABLE
        } catch {
            return UNREADABLE
        }
    }
    return {
        async read() {
            if (typeof kept !== 'string' && kept.until > ctx.now().getTime())
                return kept
            pending ??= ask().finally(() => {
                pending = null
            })
            kept = await pending
            if (typeof kept !== 'string' && !kept.token) kept = UNREADABLE
            if (typeof kept === 'string') return { error: kept }
            rememberSecret(kept.token)
            return kept
        },
        forget() {
            kept = UNREADABLE
        },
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
        home?: string
    },
): Ctx {
    let setting: Promise<Reader | null> | null = null
    let app: { id: string; reader: Reader } | null = null
    let own: Promise<[string, string][]> | null = null
    const fromSetting = () =>
        (setting ??= sourceOf(ctx, options.configDir, options.env)
            .then((source) => (source ? tokenReader(ctx, source) : null))
            // A file that could not be read is read again, once it is corrected.
            .catch((error: unknown) => {
                setting = null
                throw error
            }))
    const readApp = async () =>
        options.home ? await readGithubApp(ctx, options.home) : null
    // Read each time: it is connected, or connected again, while this runs.
    const fromApp = async (): Promise<Reader | null> => {
        const found = await readApp()
        if (!found?.installationId) return null
        const id = `${found.appId}/${found.installationId}`
        if (app?.id !== id) app = { id, reader: tokenReader(ctx, found) }
        return app.reader
    }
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
        async signIn() {
            const found = await readApp()
            return {
                by:
                    (await fromSetting()) ? 'token'
                    : found?.installationId ? 'app'
                    : 'computer',
                login: found && `${found.slug}[bot]`,
            }
        },
        async exec(cmd, args, opts) {
            const index = cmd === 'git' ? helperIndex(opts) : null
            if (cmd !== 'gh' && index === null) return ctx.exec(cmd, args, opts)
            const set = await fromSetting()
            const reader = set ?? (await fromApp())
            if (!reader)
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
            const given = await reader.read()
            // Other hosts keep the sign-in of the computer. The empty helper keeps it from GitHub.
            const besideApp = async (
                pairs: [string, string][],
            ): Promise<Record<string, string | undefined>> =>
                withPairs(opts?.env ?? {}, [
                    ...(await ownHelpers()),
                    [GITHUB_HELPER_KEY, ''],
                    ...pairs,
                ])
            if ('error' in given && !set && index !== null) {
                const alone = await ctx.exec(cmd, args, {
                    ...opts,
                    env: await besideApp(NO_GITHUB_KEY),
                })
                return alone.code !== 0 && alone.stderr.includes('github.com') ?
                        { ...alone, stderr: `${given.error}\n${alone.stderr}` }
                    :   alone
            }
            if ('error' in given)
                return {
                    code: 1,
                    stdout: '',
                    stderr: given.error,
                    timedOut: false,
                }
            const { token } = given
            const env: Record<string, string | undefined> =
                index === null ?
                    { ...opts?.env, GH_TOKEN: token, GITHUB_TOKEN: token }
                :   {
                        ...(set ?
                            {
                                ...opts?.env,
                                [`GIT_CONFIG_VALUE_${index}`]: TOKEN_HELPER,
                            }
                        :   await besideApp([
                                [GITHUB_HELPER_KEY, TOKEN_HELPER],
                                ...NO_GITHUB_KEY,
                            ])),
                        [TOKEN_VAR]: token,
                    }
            const result = await ctx.exec(cmd, args, { ...opts, env })
            if (result.code !== 0 && /HTTP 401/.test(result.stderr))
                reader.forget()
            return scrub(result, token)
        },
    }
}
