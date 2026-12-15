import type { Ctx } from '../../core/ctx.ts'
import type { Detector } from '../../core/detector.ts'
import type { RawFinding } from '../../core/finding.ts'
import {
    type GhPull,
    ageDays,
    checksState,
    githubRepo,
    isBot,
    listPulls,
} from './gh.ts'

export const STALE_DAYS = 14
export const BOT_GREEN_DAYS = 1
export const BOT_RED_DAYS = 3
export const BOT_RED_MEDIUM_DAYS = 7

function evidenceOf(
    pull: GhPull,
    now: Date,
    checks: Awaited<ReturnType<typeof checksState>>,
) {
    return {
        number: pull.number,
        title: pull.title,
        author: pull.author,
        url: pull.url,
        ageDays: ageDays(now, pull.createdAt),
        idleDays: ageDays(now, pull.updatedAt),
        checks: checks.state,
        failingChecks: checks.failing,
    }
}

async function forEachPull(
    ctx: Ctx,
    pick: (
        pull: GhPull,
        checks: Awaited<ReturnType<typeof checksState>>,
    ) => RawFinding | null,
    wants: (pull: GhPull) => boolean,
    repoOf: string,
): Promise<RawFinding[]> {
    const out: RawFinding[] = []
    for (const pull of (await listPulls(ctx, repoOf)).filter(wants)) {
        if (pull.draft) continue
        const found = pick(pull, await checksState(ctx, repoOf, pull.sha))
        if (found) out.push(found)
    }
    return out
}

export function makeCiStalePr(options: { staleDays?: number } = {}): Detector {
    const staleDays = options.staleDays ?? STALE_DAYS
    return {
        id: 'ci/stale-pr',
        watcher: 'ci',
        title: 'Pull requests do not sit untouched',
        applies: (app) => app.remote !== null,
        async run(app, ctx) {
            const repo = await githubRepo(app, ctx)
            if (!repo) return []
            const now = ctx.now()
            return forEachPull(
                ctx,
                (pull, checks) => {
                    const idle = ageDays(now, pull.updatedAt)
                    const bot = isBot(pull)
                    if (bot && checks.state === 'red') return null
                    const mergeable = bot && checks.state === 'green'
                    return {
                        kind: 'stale-pr',
                        subject: `#${pull.number}`,
                        severity: 'low',
                        title:
                            mergeable ?
                                `Mergeable bot pull request #${pull.number} untouched for ${idle} days`
                            :   `Pull request #${pull.number} untouched for ${idle} days`,
                        detail: `#${pull.number} "${pull.title}" by ${pull.author} has had no activity for ${idle} days; its checks are ${checks.state}.`,
                        evidence: {
                            ...evidenceOf(pull, now, checks),
                            mergeable,
                        },
                        fix: 'none',
                    }
                },
                (pull) => ageDays(now, pull.updatedAt) >= staleDays,
                repo,
            )
        },
    }
}

export const ciStalePr = makeCiStalePr()

export const ciBotPr: Detector = {
    id: 'ci/bot-pr',
    watcher: 'ci',
    title: 'Bot pull requests are merged or fixed',
    applies: (app) => app.remote !== null,
    async run(app, ctx) {
        const repo = await githubRepo(app, ctx)
        if (!repo) return []
        const now = ctx.now()
        return forEachPull(
            ctx,
            (pull, checks) => {
                const age = ageDays(now, pull.createdAt)
                if (checks.state === 'green') {
                    if (
                        age < BOT_GREEN_DAYS
                        || ageDays(now, pull.updatedAt) >= STALE_DAYS
                    )
                        return null
                    return {
                        kind: 'bot-pr',
                        subject: `#${pull.number}`,
                        severity: 'low',
                        title: `Bot pull request #${pull.number} is mergeable`,
                        detail: `${pull.author} opened #${pull.number} "${pull.title}" ${age} days ago and every check is green.`,
                        evidence: {
                            ...evidenceOf(pull, now, checks),
                            mergeable: true,
                        },
                        fix: 'none',
                    }
                }
                if (checks.state === 'red' && age >= BOT_RED_DAYS)
                    return {
                        kind: 'bot-pr',
                        subject: `#${pull.number}`,
                        severity: age > BOT_RED_MEDIUM_DAYS ? 'medium' : 'low',
                        title: `Bot pull request #${pull.number} fails ${checks.failing[0] ?? 'a check'}`,
                        detail: `${pull.author} opened #${pull.number} "${pull.title}" ${age} days ago and ${checks.failing.join(', ')} is failing.`,
                        evidence: {
                            ...evidenceOf(pull, now, checks),
                            mergeable: false,
                        },
                        fix: 'none',
                    }
                return null
            },
            isBot,
            repo,
        )
    },
}
