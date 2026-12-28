import { createSign } from 'node:crypto'
import { join } from 'node:path'
import type { Ctx } from './ctx.ts'
import { chmodSync, mkdirSync, renameSync, writeFileSync } from './disk.ts'
import { ConfigError } from './errors.ts'
import { rememberSecret } from './scrub.ts'

export type GithubApp = {
    appId: number
    slug: string
    pem: string
    webhookSecret: string | null
    // Kept for a public App only, to sign people in.
    clientId?: string
    clientSecret?: string
    // Anyone on GitHub may install it, not only the account that made it.
    public: boolean
    installationId: number | null
    account: string | null
}

const fileOf = (home: string): string => join(home, 'github-app.json')

function remember({ pem, webhookSecret, clientSecret }: GithubApp): void {
    rememberSecret(webhookSecret)
    rememberSecret(clientSecret)
    // By line, so it is known whichever way its line ends are written.
    for (const line of pem.split('\n'))
        if (!line.startsWith('-----')) rememberSecret(line.trim())
}

export async function readGithubApp(
    ctx: Ctx,
    home: string,
): Promise<GithubApp | null> {
    const text = await ctx.readFile(fileOf(home))
    if (text === null) return null
    let app: GithubApp
    try {
        app = JSON.parse(text) as GithubApp
    } catch {
        throw new ConfigError(`${fileOf(home)} cannot be read`)
    }
    remember(app)
    return app
}

export function writeGithubApp(home: string, app: GithubApp): void {
    remember(app)
    const file = fileOf(home)
    mkdirSync(home, { recursive: true })
    writeFileSync(`${file}.new`, JSON.stringify(app), { mode: 0o600 })
    chmodSync(`${file}.new`, 0o600)
    renameSync(`${file}.new`, file)
}

const part = (value: object): string =>
    Buffer.from(JSON.stringify(value)).toString('base64url')

export function appJwt(app: GithubApp, now: Date): string {
    const at = Math.floor(now.getTime() / 1000)
    const text = `${part({ alg: 'RS256', typ: 'JWT' })}.${part({
        // GitHub refuses a clock ahead of its own, and more than 10 minutes.
        iat: at - 60,
        exp: at + 9 * 60,
        iss: String(app.appId),
    })}`
    const signature = createSign('RSA-SHA256')
        .update(text)
        .sign(app.pem, 'base64url')
    return `${text}.${signature}`
}

export type Answer = { status: number; body: unknown }

// '' when GitHub refuses the code, null when it does not answer.
export async function userToken(
    ctx: Ctx,
    { clientId, clientSecret }: GithubApp,
    code: string,
): Promise<string | null> {
    try {
        const response = await ctx.fetch(
            'https://github.com/login/oauth/access_token',
            {
                method: 'POST',
                headers: {
                    accept: 'application/json',
                    'content-type': 'application/json',
                    'user-agent': 'maintain',
                },
                body: JSON.stringify({
                    client_id: clientId,
                    client_secret: clientSecret,
                    code,
                }),
                signal: AbortSignal.timeout(20_000),
            },
        )
        if (!response.ok) return null
        const { access_token: token = '' } = (await response.json()) as {
            access_token?: string
        }
        rememberSecret(token)
        return token
    } catch {
        return null
    }
}

// Resolves to null when GitHub gives no answer that can be relied on.
export async function askGithub(
    ctx: Ctx,
    // The App itself, or the token of a person signed in to it.
    by: GithubApp | string | null,
    path: string,
    method: 'GET' | 'POST' = 'GET',
): Promise<Answer | null> {
    try {
        const response = await ctx.fetch(
            `${process.env.MAINTAIN_GITHUB_API || 'https://api.github.com'}/${path}`,
            {
                method,
                headers: {
                    accept: 'application/vnd.github+json',
                    'user-agent': 'maintain',
                    ...(by && {
                        authorization: `Bearer ${typeof by === 'string' ? by : appJwt(by, ctx.now())}`,
                    }),
                },
                signal: AbortSignal.timeout(20_000),
            },
        )
        const { status } = response
        // Too many calls is a 403 too, and says nothing of the App.
        const slowed =
            response.headers.get('x-ratelimit-remaining') === '0'
            || response.headers.has('retry-after')
        if (status === 429 || status >= 500 || (status === 403 && slowed))
            return null
        return { status, body: await response.json().catch(() => null) }
    } catch {
        return null
    }
}
