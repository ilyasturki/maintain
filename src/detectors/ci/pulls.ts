import type { Ctx } from '../../core/ctx.ts'
import type { Detector } from '../../core/detector.ts'
import type { RawFinding } from '../../core/finding.ts'
import type { Json } from '../../core/types.ts'
import {
    STALE_DAYS,
    assessAll,
    botSettings,
    summaryOf,
} from './bot-pr-gates.ts'
import {
    type GhPull,
    ageDays,
    checksState,
    githubRepo,
    isBot,
    listPulls,
} from './gh.ts'
import { titles } from '../titles.ts'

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
                        title: titles.changeWaiting(idle),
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
        const settings = await botSettings(ctx, app)
        const out: RawFinding[] = []
        for (const a of await assessAll(ctx, app, settings)) {
            const { pull, checks } = a
            const age = ageDays(now, pull.createdAt)
            const evidence = {
                ...evidenceOf(pull, now, checks),
                mergeable: checks.state === 'green',
                sha: pull.sha,
                headRef: a.headRef,
                action: a.action,
                class: a.action === 'none' ? null : a.class,
                updates: a.packages,
                gates: a.gates,
                reason: a.reason,
                replacedBy: a.replacedBy,
                missingFile: a.missingFile,
            } as unknown as Json
            const base = {
                kind: 'bot-pr',
                subject: `#${pull.number}`,
                evidence,
            }
            if (a.action === 'close') {
                out.push({
                    ...base,
                    severity: 'low',
                    title: titles.updateDead(
                        a.packages.flatMap(({ name, to }) =>
                            to ? [`${name} to ${to}`] : [],
                        ),
                        pull.number,
                    ),
                    detail: `${pull.author} opened #${pull.number} "${pull.title}" and ${a.reason}. Closing it needs a one-line comment saying why.`,
                    fix: 'merge-pr',
                })
                continue
            }
            if (checks.state === 'green') {
                if (
                    a.ageHours
                        < Math.min(BOT_GREEN_DAYS * 24, settings.minAgeHours)
                    || ageDays(now, pull.updatedAt) >= STALE_DAYS
                )
                    continue
                const safe = a.action === 'merge'
                const [major, ...others] = a.packages.filter(
                    (p) => p.class === 'major',
                )
                out.push({
                    ...base,
                    severity: 'low',
                    title:
                        safe ?
                            titles.updateReady(a.packages.map((p) => p.name))
                        : a.action !== 'ask' || !major?.to ? titles.updateHeld()
                        : others.length === 0 ?
                            titles.newVersion(major.name, major.to)
                        :   titles.newVersions(others.length + 1),
                    detail:
                        safe ?
                            `${pull.author} opened #${pull.number} "${pull.title}" ${age} days ago: ${summaryOf(a)}. Every check is green and only dependency files change.`
                        :   `${pull.author} opened #${pull.number} "${pull.title}" ${age} days ago and every check is green, but it is not merged alone: ${a.reason}.`,
                    fix: safe || a.action === 'ask' ? 'merge-pr' : 'none',
                })
                continue
            }
            if (checks.state === 'red' && age >= BOT_RED_DAYS)
                out.push({
                    ...base,
                    severity: age > BOT_RED_MEDIUM_DAYS ? 'medium' : 'low',
                    title: titles.updateFailing(),
                    detail: `${pull.author} opened #${pull.number} "${pull.title}" ${age} days ago and ${checks.failing.join(', ')} is failing.`,
                    fix: 'none',
                })
        }
        return out
    },
}
