import { randomBytes } from 'node:crypto'
import { dirname, join } from 'node:path'
import { chmodSync, mkdirSync, writeFileSync } from '../core/disk.ts'
import type { Ctx } from '../core/ctx.ts'
import { ConfigError } from '../core/errors.ts'
import { rememberSecret } from '../core/scrub.ts'

export type WebToken = { token: string; generatedAt: string | null }

export async function loadToken(
    ctx: Ctx,
    configDir: string,
    env: Record<string, string | undefined>,
    dataDir: string,
): Promise<WebToken> {
    const given = await configuredToken(ctx, configDir, env)
    rememberSecret(given)
    if (given) return { token: given, generatedAt: null }
    const file = join(dataDir, 'web-token')
    const kept = (await ctx.readFile(file))?.trim()
    rememberSecret(kept)
    if (kept) return { token: kept, generatedAt: null }
    const token = randomBytes(32).toString('hex')
    rememberSecret(token)
    if (ctx.dry) return { token, generatedAt: null }
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, `${token}\n`, { mode: 0o600 })
    chmodSync(file, 0o600)
    return { token, generatedAt: file }
}

async function configuredToken(
    ctx: Ctx,
    configDir: string,
    env: Record<string, string | undefined>,
): Promise<string | null> {
    if (env.MAINTAIN_TOKEN?.trim()) return env.MAINTAIN_TOKEN.trim()
    const file = join(configDir, 'config.toml')
    const text = await ctx.readFile(file)
    if (text === null) return null
    let table: Record<string, unknown>
    try {
        table = Bun.TOML.parse(text) as Record<string, unknown>
    } catch {
        return null
    }
    const web = table.web as { token?: unknown } | undefined
    if (web?.token === undefined) return null
    if (typeof web.token !== 'string')
        throw new ConfigError(
            `${file}: web.token must be the path of a file holding the token`,
        )
    const secret = await ctx.readFile(web.token)
    if (secret === null)
        throw new ConfigError(`${file}: cannot read web.token ${web.token}`)
    return secret.trim() || null
}
