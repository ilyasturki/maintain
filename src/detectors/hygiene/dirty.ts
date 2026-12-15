import type { Ctx } from '../../core/ctx.ts'
import type { Detector } from '../../core/detector.ts'
import { DAY_MS } from '../ci/gh.ts'
import { git } from './git.ts'

export const DIRTY_DAYS = 7

async function mtimes(
    ctx: Ctx,
    cwd: string,
    files: string[],
): Promise<Map<string, number>> {
    const found = new Map<string, number>()
    for (const flags of [
        ['-c', '%Y'],
        ['-f', '%m'],
    ]) {
        const result = await ctx.exec('stat', [...flags, '--', ...files], {
            cwd,
            timeoutMs: 30_000,
        })
        const lines = result.stdout.split('\n').filter(Boolean)
        if (lines.length !== files.length) continue
        files.forEach((file, i) => found.set(file, Number(lines[i]) * 1000))
        return found
    }
    return found
}

export const dirty: Detector = {
    id: 'hygiene/dirty',
    watcher: 'hygiene',
    title: 'Working tree is committed',
    applies: () => true,
    async run(app, ctx) {
        const status = await git(ctx, app, [
            'status',
            '--porcelain=v1',
            '-z',
            '--untracked-files=all',
        ])
        if (!status) return []
        const entries = status.split('\0').filter((e) => e.length > 3)
        const files: string[] = []
        for (const entry of entries)
            if (!entry.startsWith(' D') && !entry.startsWith('D '))
                files.push(entry.slice(3))
        if (files.length === 0) return []
        const times = await mtimes(ctx, app.path, files)
        const dated = files
            .filter((file) => times.has(file))
            .map((file) => ({ file, at: times.get(file) as number }))
            .toSorted((a, b) => a.at - b.at || a.file.localeCompare(b.file))
        const oldest = dated[0]
        if (!oldest || ctx.now().getTime() - oldest.at < DIRTY_DAYS * DAY_MS)
            return []
        return [
            {
                kind: 'dirty',
                subject: 'working-tree',
                severity: 'info',
                title: `${files.length} uncommitted file${files.length === 1 ? '' : 's'}, the oldest change from ${new Date(oldest.at).toISOString().slice(0, 10)}`,
                detail: `${app.name} has uncommitted changes older than ${DIRTY_DAYS} days.`,
                evidence: {
                    count: files.length,
                    oldestFile: oldest.file,
                    oldest: new Date(oldest.at).toISOString(),
                    files: files.toSorted().slice(0, 10),
                },
                fix: 'none',
            },
        ]
    },
}
