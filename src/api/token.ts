import { join } from 'node:path'
import type { Ctx } from '../core/ctx.ts'
import { ConfigError } from '../core/errors.ts'

export async function loadToken(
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
