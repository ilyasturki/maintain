import type { Ctx } from '../../core/ctx.ts'
import { safeGit } from '../../core/git.ts'
import type { Detector } from '../../core/detector.ts'
import type { RawFinding } from '../../core/finding.ts'
import type { Recipe } from '../../core/recipe.ts'
import type { App } from '../../core/registry.ts'
import type { Json } from '../../core/types.ts'
import {
    FAILURE_WORDS,
    type FailureClass,
    PERMISSIONS_FIX_ARGS,
    RERUN_ADVICE,
    classifyLog,
} from './classes.ts'
import {
    GhError,
    RED_CONCLUSIONS,
    type GhRun,
    byWorkflow,
    gh,
    githubRepo,
    listJobs,
    listRuns,
} from './gh.ts'
import { cleanLog, nixHashes, tailRedacted } from './log.ts'
import { titles } from '../titles.ts'

export const DEFAULT_SETTLE_MS = 30 * 60_000
import { packageTool } from '../deps/tool.ts'

const FIX_SCRIPTS = [
    'lint:fix',
    'fix',
    'format:write',
    'format:fix',
    'lint-fix',
]
const CLASSIFIED_LINES = 5000

type Outcome = {
    class: FailureClass | 'flaky'
    fix: RawFinding['fix']
    recipe?: Recipe
    extra: Record<string, Json>
    advice: string
}

async function scriptRecipe(app: App, ctx: Ctx): Promise<Recipe | null> {
    const text = await ctx.readFile(`${app.path}/package.json`)
    if (text === null) return null
    let scripts: Record<string, unknown> = {}
    try {
        scripts =
            (JSON.parse(text) as { scripts?: Record<string, unknown> }).scripts
            ?? {}
    } catch {
        return null
    }
    const script = FIX_SCRIPTS.find((name) => typeof scripts[name] === 'string')
    if (!script) return null
    const runner = await packageTool(
        ctx,
        app.path,
        '',
        app.stacks.includes('bun') ? 'bun' : 'npm',
    )
    return { commands: [[runner, 'run', script]], allowedPaths: ['**'] }
}

async function hashFiles(
    app: App,
    ctx: Ctx,
    specified: string,
): Promise<string[]> {
    const result = await safeGit(ctx, app.path, [
        'grep',
        '-l',
        '-F',
        '--',
        specified,
    ])
    if (result.code !== 0) return []
    return result.stdout.split('\n').filter(Boolean).toSorted()
}

function escapeSed(text: string): string {
    return text.replaceAll(/[\\|&.*[\]^$]/g, (char) => `\\${char}`)
}

async function decide(
    app: App,
    ctx: Ctx,
    repo: string,
    lines: string[],
    cls: FailureClass,
    rerunPassed: boolean,
): Promise<Outcome> {
    switch (cls) {
        case 'nix-hash-mismatch': {
            const hashes = nixHashes(lines)
            if (!hashes)
                return {
                    class: cls,
                    fix: 'agent',
                    extra: {},
                    advice: 'Update the fixed-output hash.',
                }
            const files = await hashFiles(app, ctx, hashes.specified)
            const file = files[0] ?? null
            const extra = { ...hashes, file, files }
            if (!file)
                return {
                    class: cls,
                    fix: 'agent',
                    extra,
                    advice: 'The specified hash is not in the repo: find where it comes from.',
                }
            return {
                class: cls,
                fix: 'deterministic',
                extra,
                advice: `Replace the specified hash by the one nix got in ${file}.`,
                recipe: {
                    commands: [
                        [
                            'sed',
                            '-i',
                            `s|${escapeSed(hashes.specified)}|${hashes.got}|g`,
                            file,
                        ],
                    ],
                    allowedPaths: [file],
                },
            }
        }
        case 'lint-format': {
            const recipe = await scriptRecipe(app, ctx)
            return recipe ?
                    {
                        class: cls,
                        fix: 'deterministic',
                        recipe,
                        extra: {
                            script: recipe.commands[0]?.join(' ') ?? null,
                        },
                        advice: "Run the repo's own fix script.",
                    }
                :   {
                        class: cls,
                        fix: 'agent',
                        extra: {},
                        advice: 'Fix the lint or format errors.',
                    }
        }
        case 'oom':
            return {
                class: cls,
                fix: 'none',
                extra: { infra: true },
                advice: RERUN_ADVICE,
            }
        case 'infra':
            return {
                class: cls,
                fix: 'none',
                extra: { infra: true },
                advice: RERUN_ADVICE,
            }
        case 'e2e-timeout':
            return rerunPassed ?
                    {
                        class: 'flaky',
                        fix: 'none',
                        extra: { infra: false, rerunPassed: true },
                        advice: 'A rerun of the same commit passed: the e2e test is flaky.',
                    }
                :   {
                        class: cls,
                        fix: 'agent',
                        extra: { rerunPassed: false },
                        advice: 'An e2e test times out: find why.',
                    }
        case 'permissions': {
            const call = `gh ${PERMISSIONS_FIX_ARGS(repo).join(' ')}`
            return {
                class: cls,
                fix: 'manual',
                extra: { ghCall: call },
                advice: `Grant the workflow permission: ${call}`,
            }
        }
        default:
            return {
                class: 'unknown',
                fix: 'agent',
                extra: {},
                advice: 'Read the log and fix the cause.',
            }
    }
}

export function makeCiRed(options: { settleMs?: number } = {}): Detector {
    const settleMs = options.settleMs ?? DEFAULT_SETTLE_MS
    return {
        id: 'ci/red',
        watcher: 'ci',
        title: 'Default branch CI is green',
        applies: (app) => app.remote !== null,
        async run(app, ctx) {
            const repo = await githubRepo(app, ctx)
            if (!repo) return []
            const runs = await listRuns(ctx, repo, app.defaultBranch)
            const out: RawFinding[] = []
            for (const [path, list] of byWorkflow(runs)) {
                const completed = list.filter((r) => r.status === 'completed')
                const last = completed[completed.length - 1]
                if (
                    !last?.conclusion
                    || !RED_CONCLUSIONS.includes(last.conclusion)
                )
                    continue
                if (ctx.now().getTime() - Date.parse(last.updatedAt) < settleMs)
                    continue
                out.push(await finding(app, ctx, repo, path, last, completed))
            }
            return out
        },
    }
}

async function finding(
    app: App,
    ctx: Ctx,
    repo: string,
    path: string,
    last: GhRun,
    completed: GhRun[],
): Promise<RawFinding> {
    const jobs = (await listJobs(ctx, repo, last.id)).filter(
        (job) => job.conclusion === 'failure' || job.conclusion === 'timed_out',
    )
    let lines: string[] = []
    try {
        lines = cleanLog(
            await gh(ctx, [
                'run',
                'view',
                String(last.id),
                '-R',
                repo,
                '--log-failed',
            ]),
        )
    } catch (error) {
        if (!(error instanceof GhError)) throw error
    }
    const cls = classifyLog(lines.slice(-CLASSIFIED_LINES).join('\n'))
    const rerunPassed = completed.some(
        (run) => run.sha === last.sha && run.conclusion === 'success',
    )
    const outcome = await decide(
        app,
        ctx,
        repo,
        lines.slice(-CLASSIFIED_LINES),
        cls,
        rerunPassed,
    )
    const file = path.split('/').pop() ?? path
    return {
        kind: 'red',
        subject: path,
        severity: app.tier === 'prod' ? 'high' : 'medium',
        title: titles.checksFailing(),
        detail: `${file} on ${app.defaultBranch} has been failing since ${last.updatedAt} (${FAILURE_WORDS[outcome.class]}). ${outcome.advice}`,
        evidence: {
            workflow: last.workflow,
            path,
            class: outcome.class,
            runId: last.id,
            url: last.url,
            failedJobs: jobs.map((job) => ({
                name: job.name,
                steps: job.failedSteps,
            })),
            headCommit: { sha: last.sha, title: last.title },
            since: last.updatedAt,
            log: tailRedacted(lines),
            ...outcome.extra,
        },
        fix: outcome.fix,
        ...(outcome.recipe ? { recipe: outcome.recipe } : {}),
    }
}

export const ciRed = makeCiRed()
