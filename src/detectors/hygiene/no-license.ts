import type { Detector } from '../../core/detector.ts'
import { ghJson, githubRepo } from '../ci/gh.ts'
import { trackedFiles } from '../ci/repo.ts'

export const noLicense: Detector = {
    id: 'hygiene/no-license',
    watcher: 'hygiene',
    title: 'Repository has a license',
    applies: (app) => app.remote !== null,
    async run(app, ctx) {
        const repo = await githubRepo(app, ctx)
        if (!repo) return []
        const info = await ghJson<{ private: boolean }>(ctx, [
            'api',
            `repos/${repo}`,
        ])
        const files = await trackedFiles(app, ctx)
        if (
            files.some((file) =>
                /^(?:licen[cs]e|copying|unlicense)(?:\.[a-z]+)?$/i.test(file),
            )
        )
            return []
        return [
            {
                kind: 'no-license',
                subject: 'LICENSE',
                severity: info.private ? 'info' : 'low',
                title:
                    info.private ?
                        'Private repository without a LICENSE file'
                    :   'Public repository without a LICENSE file',
                detail:
                    info.private ?
                        `${repo} is private and has no license; add one before sharing it.`
                    :   `${repo} is public but has no license, so nobody may legally reuse it.`,
                evidence: { repo, private: info.private },
                fix: 'none',
            },
        ]
    },
}
