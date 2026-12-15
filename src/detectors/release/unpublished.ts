import type { Detector } from '../../core/detector.ts'
import type { RawFinding } from '../../core/finding.ts'
import {
    GhError,
    RED_CONCLUSIONS,
    byWorkflow,
    ghJson,
    githubRepo,
    listRuns,
} from '../ci/gh.ts'
import { listTags } from './git.ts'

const SETTLE_MS = 2 * 3_600_000

type Release = {
    tag_name: string
    draft: boolean
    assets: { name: string }[]
}

const PICTURES = /\.(png|jpe?g|gif|webp|svg|avif|mp4|webm)$/i

const stem = (name: string): string =>
    name.replace(/v?\d+\.\d+(?:\.\d+)?/g, 'N')

function missingFiles(current: Release, before: Release): string[] {
    const have = new Set(current.assets.map((a) => stem(a.name)))
    return before.assets
        .filter((a) => !PICTURES.test(a.name) && !have.has(stem(a.name)))
        .map((a) => a.name)
}

export const releaseUnpublished: Detector = {
    id: 'release/unpublished',
    watcher: 'release',
    title: 'The latest tag is published with its files',
    applies: (app) => app.remote !== null,
    async run(app, ctx) {
        const repo = await githubRepo(app, ctx)
        if (!repo) return []
        const tags = (await listTags(ctx, app, '.', null))
            .filter((tag) => !tag.version.pre)
            .slice(0, 2)
        const [latest, previous] = tags
        if (!latest) return []
        if (ctx.now().getTime() - latest.at.getTime() < SETTLE_MS) return []
        const releases = await ghJson<Release[]>(ctx, [
            'api',
            `repos/${repo}/releases?per_page=100`,
        ])
        const byTag = new Map(releases.map((r) => [r.tag_name, r]))
        const current = byTag.get(latest.name)
        const before = previous ? byTag.get(previous.name) : undefined
        const reasons: string[] = []
        const evidence: Record<string, number | string | string[]> = {
            tag: latest.name,
        }
        if (!current || current.draft) {
            if (before && !before.draft)
                reasons.push(
                    current ?
                        `${latest.name} is only a draft release`
                    :   `${latest.name} has no GitHub release, but ${previous?.name} has one`,
                )
        }
        if (current && !current.draft && before && !before.draft) {
            const lacking = missingFiles(current, before)
            if (lacking.length > 0) {
                evidence.missing = lacking
                reasons.push(
                    `${latest.name} lacks ${lacking.join(', ')}, which ${previous?.name} had`,
                )
            }
        }
        let red: string[] = []
        try {
            const runs = await listRuns(ctx, repo, latest.name)
            red = [...byWorkflow(runs.filter((r) => r.branch === latest.name))]
                .map(([, list]) =>
                    list.findLast((r) => r.status === 'completed'),
                )
                .filter(
                    (run) =>
                        run !== undefined
                        && run.conclusion !== null
                        && RED_CONCLUSIONS.includes(run.conclusion),
                )
                .map((run) => run?.workflow ?? '')
        } catch (error) {
            if (!(error instanceof GhError)) throw error
        }
        if (red.length > 0) {
            evidence.failing = red
            reasons.push(`${red.join(', ')} failed on ${latest.name}`)
        }
        if (reasons.length === 0) return []
        const finding: RawFinding = {
            kind: 'unpublished',
            subject: latest.name,
            severity: 'medium',
            title: `${latest.name} is not fully published`,
            detail: `${reasons.join('; ')}.`,
            evidence,
            fix: 'none',
        }
        return [finding]
    },
}
