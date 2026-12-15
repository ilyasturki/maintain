import type { Detector } from '../../core/detector.ts'
import { git, listTags } from './git.ts'

export const releaseBranchDrift: Detector = {
    id: 'release/branch-drift',
    watcher: 'release',
    title: 'The release branch is not behind the latest tag',
    applies: () => true,
    async run(app, ctx) {
        let branch: string | null = null
        for (const ref of ['origin/release', 'release'])
            if (
                (await git(ctx, app, ['rev-parse', '--verify', '-q', ref])).ok
            ) {
                branch = ref
                break
            }
        if (!branch) return []
        const tag = (await listTags(ctx, app, '.', null))[0]
        if (!tag || tag.version.pre) return []
        const behind = await git(ctx, app, [
            'rev-list',
            '--count',
            `${branch}..${tag.name}`,
        ])
        const count = Number(behind.out)
        if (!behind.ok || !(count > 0)) return []
        return [
            {
                kind: 'branch-drift',
                subject: 'release',
                severity: 'low',
                title: `The release branch is behind ${tag.name}`,
                detail: `The release branch lacks ${count} commit${count === 1 ? '' : 's'} that ${tag.name} contains, so what it deploys is older than the latest tag.`,
                evidence: { branch, tag: tag.name, behind: count },
                fix: 'none',
            },
        ]
    },
}
