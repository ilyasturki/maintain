import type { Ctx } from '../../core/ctx.ts'
import type { App } from '../../core/registry.ts'
import { type Version, compareVersions, parseVersion } from './semver.ts'

export type Tag = { name: string; version: Version; at: Date }

export async function git(
    ctx: Ctx,
    app: App,
    args: string[],
): Promise<{ ok: boolean; out: string }> {
    const result = await ctx.exec('git', args, {
        cwd: app.path,
        timeoutMs: 30_000,
    })
    return { ok: result.code === 0, out: result.stdout.trim() }
}

export async function baseRef(ctx: Ctx, app: App): Promise<string | null> {
    for (const ref of [`origin/${app.defaultBranch}`, app.defaultBranch])
        if ((await git(ctx, app, ['rev-parse', '--verify', '-q', ref])).ok)
            return ref
    return null
}

export function prefixesFor(path: string): string[] {
    if (path === '.') return []
    const name = path.split('/').at(-1) as string
    return [`${path}/`, `${name}@`, `${name}/`, `${name}-`, `${name}_`]
}

export function tagVersion(name: string, path: string): Version | null {
    const plain = parseVersion(name)
    if (plain) return plain
    for (const prefix of prefixesFor(path))
        if (name.startsWith(prefix))
            return parseVersion(name.slice(prefix.length))
    return null
}

export async function listTags(
    ctx: Ctx,
    app: App,
    path: string,
    merged: string | null,
): Promise<Tag[]> {
    const listing = await git(ctx, app, [
        'for-each-ref',
        ...(merged ? [`--merged=${merged}`] : []),
        '--format=%(refname:short)%09%(creatordate:unix)',
        'refs/tags',
    ])
    if (!listing.ok) return []
    const tags: Tag[] = []
    for (const line of listing.out.split('\n').filter(Boolean)) {
        const [name = '', stamp = '0'] = line.split('\t')
        const version = tagVersion(name, path)
        if (version)
            tags.push({ name, version, at: new Date(Number(stamp) * 1000) })
    }
    return tags.toSorted(
        (a, b) =>
            compareVersions(b.version, a.version)
            || a.name.localeCompare(b.name),
    )
}
