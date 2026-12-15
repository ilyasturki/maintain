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
    const web = table.web as { tokenFile?: unknown } | undefined
    if (web?.tokenFile === undefined) return null
    if (typeof web.tokenFile !== 'string')
        throw new ConfigError(`${file}: web.tokenFile must be a path`)
    const secret = await ctx.readFile(web.tokenFile)
    if (secret === null)
        throw new ConfigError(
            `${file}: cannot read web.tokenFile ${web.tokenFile}`,
        )
    return secret.trim() || null
}
