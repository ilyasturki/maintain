import { join } from 'node:path'
import type { Ctx } from '../core/ctx.ts'
import { parseGlobalConfig } from '../core/policy.ts'
import {
    DEFAULT_SETTINGS,
    type GlobalSettings,
    parseSections,
} from '../core/settings.ts'
import { parseToml } from '../core/toml.ts'

export async function loadGlobalSettings(
    ctx: Ctx,
    configDirectory: string,
): Promise<GlobalSettings> {
    const file = join(configDirectory, 'config.toml')
    const text = await ctx.readFile(file)
    if (text === null) return DEFAULT_SETTINGS
    parseGlobalConfig(file, text)
    const parsed = parseSections(file, parseToml(file, text), 'global')
    return {
        schedule: parsed.schedule,
        watchers: parsed.watchers,
        detectors: parsed.detectors,
        notify: parsed.notify ?? DEFAULT_SETTINGS.notify,
        baseUrl: parsed.baseUrl ?? null,
        trials: parsed.trials ?? null,
        retentionDays: parsed.retentionDays ?? DEFAULT_SETTINGS.retentionDays,
        appsAtOnce: parsed.appsAtOnce ?? DEFAULT_SETTINGS.appsAtOnce,
        dryRun: parsed.dryRun ?? DEFAULT_SETTINGS.dryRun,
        review: parsed.review ?? DEFAULT_SETTINGS.review,
        ai: parsed.ai ?? DEFAULT_SETTINGS.ai,
    }
}
