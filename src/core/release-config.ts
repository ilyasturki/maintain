import { join } from 'node:path'
import type { Ctx } from './ctx.ts'
import type { App } from './registry.ts'
import { type Table, fail, isTable, parseToml, rejectUnknown } from './toml.ts'

export type ReleaseConfig = { paths: string[] }

export function parseReleaseTable(file: string, value: unknown): ReleaseConfig {
    if (!isTable(value)) return fail(file, 'release', 'a table')
    rejectUnknown(file, value, 'release.', ['paths'])
    const { paths = ['.'] } = value
    if (
        !Array.isArray(paths)
        || paths.length === 0
        || !paths.every(
            (path) =>
                typeof path === 'string'
                && path !== ''
                && !path.startsWith('/')
                && !path.split('/').includes('..'),
        )
    )
        fail(file, 'release.paths', 'a list of folders inside the repository')
    return { paths: paths as string[] }
}

export function validateRelease(file: string, table: Table): void {
    if (table.release !== undefined) parseReleaseTable(file, table.release)
}

export async function resolveReleaseConfig(
    ctx: Ctx,
    app: App,
): Promise<ReleaseConfig> {
    const file = join(app.path, '.maintain.toml')
    const text = await ctx.readFile(file)
    if (text === null) return { paths: ['.'] }
    const table = parseToml(file, text)
    return table.release === undefined ?
            { paths: ['.'] }
        :   parseReleaseTable(file, table.release)
}
