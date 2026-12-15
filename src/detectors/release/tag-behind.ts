import type { Ctx } from '../../core/ctx.ts'
import type { Detector } from '../../core/detector.ts'
import type { RawFinding } from '../../core/finding.ts'
import type { App } from '../../core/registry.ts'
import { resolveReleaseConfig } from '../../core/release-config.ts'
import { baseRef, git, listTags } from './git.ts'

const DAY_MS = 86_400_000
export const BEHIND_LOW_DAYS = 30
const VISIBLE = new Set(['feat', 'fix', 'perf', 'revert'])
const PREFIX = /^(\w+)(?:\(([^)]*)\))?(!)?:/
const BUILD_SCOPES = new Set([
    'build',
    'chore',
    'ci',
    'deps',
    'dev',
    'flake',
    'format',
    'lint',
    'nix',
    'release',
    'style',
    'test',
    'tests',
    'tooling',
    'workflow',
])

async function shippingBranch(
    ctx: Ctx,
    app: App,
    tag: string,
): Promise<string | null> {
    for (const branch of ['origin/release', 'release']) {
        if (!(await git(ctx, app, ['rev-parse', '--verify', '-q', branch])).ok)
            continue
        if (
            (await git(ctx, app, ['merge-base', '--is-ancestor', tag, branch]))
                .ok
        )
            return branch
        return null
    }
    return null
}

export const releaseTagBehind: Detector = {
    id: 'release/tag-behind',
    watcher: 'release',
    title: 'Releases follow the changes people can see',
    applies: () => true,
    async run(app, ctx) {
        const ref = await baseRef(ctx, app)
        if (!ref) return []
        const { paths } = await resolveReleaseConfig(ctx, app)
        const findings: RawFinding[] = []
        for (const path of paths) {
            const tag = (await listTags(ctx, app, path, ref))[0]
            if (!tag) continue
            const shipping = await shippingBranch(ctx, app, tag.name)
            const log = await git(ctx, app, [
                'log',
                '--no-merges',
                '--format=%ct%x09%s',
                `${tag.name}..${ref}`,
                ...(shipping ? [`^${shipping}`] : []),
                ...(path === '.' ? [] : ['--', path]),
            ])
            if (!log.ok) continue
            const types: Record<string, number> = {}
            let oldest = Number.POSITIVE_INFINITY
            let count = 0
            for (const line of log.out.split('\n').filter(Boolean)) {
                const [stamp = '', ...rest] = line.split('\t')
                const match = PREFIX.exec(rest.join('\t'))
                if (!match) continue
                const type = (match[1] as string).toLowerCase()
                const breaking = match[3] === '!'
                const scope = (match[2] ?? '').toLowerCase()
                if (type !== 'revert' && !breaking && BUILD_SCOPES.has(scope))
                    continue
                if (!VISIBLE.has(type) && !breaking) continue
                count++
                types[type] = (types[type] ?? 0) + 1
                oldest = Math.min(oldest, Number(stamp) * 1000)
            }
            if (count === 0) continue
            const days = Math.floor((ctx.now().getTime() - oldest) / DAY_MS)
            const summary = Object.entries(types)
                .toSorted((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
                .map(([type, n]) => `${n} ${type}`)
                .join(', ')
            const where = path === '.' ? '' : ` of ${path}`
            findings.push({
                kind: 'tag-behind',
                subject: path,
                severity: days >= BEHIND_LOW_DAYS ? 'low' : 'info',
                title: `${count} visible change${count === 1 ? '' : 's'}${where} not released since ${tag.name}`,
                detail: `${count} commit${count === 1 ? '' : 's'} people can notice (${summary}) came after ${tag.name}; the oldest is ${days} day${days === 1 ? '' : 's'} old.`,
                evidence: {
                    path,
                    tag: tag.name,
                    count,
                    oldestDays: days,
                    types,
                },
                fix: 'none',
            })
        }
        return findings
    },
}
