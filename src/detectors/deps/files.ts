import { dirname, join } from 'node:path'
import type { Ctx } from '../../core/ctx.ts'
import type { App } from '../../core/registry.ts'

export const LS_FILES_ARGS = [
    'ls-files',
    '-z',
    '--cached',
    '--others',
    '--exclude-standard',
] as const

export async function repoFiles(ctx: Ctx, app: App): Promise<string[]> {
    const result = await ctx.exec('git', LS_FILES_ARGS, {
        cwd: app.path,
        timeoutMs: 15_000,
    })
    if (result.code !== 0)
        throw new Error(`git ls-files failed: ${result.stderr.trim()}`)
    return result.stdout.split('\0').filter(Boolean).toSorted()
}

export function filesNamed(files: string[], name: string): string[] {
    return files.filter((file) => file === name || file.endsWith(`/${name}`))
}

export function dirOf(file: string): string {
    const dir = dirname(file)
    return dir === '.' ? '' : dir
}

export function inRepo(dir: string, name: string): string {
    return dir === '' ? name : `${dir}/${name}`
}

export function nearestFile(
    files: Set<string>,
    dir: string,
    names: readonly string[],
): string | null {
    let current = dir
    for (;;) {
        for (const name of names) {
            const candidate = inRepo(current, name)
            if (files.has(candidate)) return candidate
        }
        if (current === '') return null
        current = dirOf(current)
    }
}

export async function readJson(
    ctx: Ctx,
    app: App,
    file: string,
): Promise<unknown> {
    const text = await ctx.readFile(join(app.path, file))
    if (text === null) throw new Error(`${file} could not be read`)
    try {
        return JSON.parse(text)
    } catch (error) {
        throw new Error(
            `${file} is not valid JSON: ${(error as Error).message}`,
            { cause: error },
        )
    }
}
