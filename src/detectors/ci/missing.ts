import { fileURLToPath } from 'node:url'
import type { Ctx } from '../../core/ctx.ts'
import type { Detector } from '../../core/detector.ts'
import type { Recipe } from '../../core/recipe.ts'
import type { App } from '../../core/registry.ts'
import { DAY_MS, githubRepo, listRuns } from './gh.ts'
import { commitsSince, trackedFiles, workflowFiles } from './repo.ts'

const NO_TEST_SCRIPT = /no test specified/i
const NOT_RUNNING_DAYS = 60

export type Template = 'bun' | 'node' | 'nix' | 'go' | 'rust' | 'python'

const COMMANDS: Record<Template, string[]> = {
    bun: ['bun install --frozen-lockfile', 'bun test'],
    node: ['npm ci', 'npm test'],
    nix: ['nix flake check'],
    go: ['go test ./...'],
    rust: ['cargo test'],
    python: ['pip install . pytest', 'pytest'],
}

export function templatePath(template: Template): string {
    return fileURLToPath(
        new URL(`./templates/${template}.yml`, import.meta.url),
    )
}

export function workflowRecipe(template: Template): Recipe {
    return {
        commands: [
            ['mkdir', '-p', '.github/workflows'],
            ['cp', templatePath(template), '.github/workflows/ci.yml'],
        ],
        allowedPaths: ['.github/workflows/*.yml'],
    }
}

type Tests = { template: Template; count: number; files: string[] }

const TEST_FILES: [Template, RegExp][] = [
    ['bun', /(?:^|\/)[^/]+\.(?:test|spec)\.[cm]?[jt]sx?$/],
    ['go', /_test\.go$/],
    ['rust', /^tests\/[^/]+\.rs$/],
    ['python', /(?:^|\/)(?:test_[^/]+|[^/]+_test)\.py$/],
]

async function findTests(app: App, ctx: Ctx): Promise<Tests | null> {
    const files = await trackedFiles(app, ctx)
    const found: Tests[] = []
    for (const [template, pattern] of TEST_FILES) {
        const matches = files.filter(
            (file) => pattern.test(file) && !file.includes('node_modules/'),
        )
        if (matches.length > 0)
            found.push({ template, count: matches.length, files: matches })
    }
    const js = app.stacks.includes('bun') ? 'bun' : 'node'
    const pkg = await ctx.readFile(`${app.path}/package.json`)
    if (pkg !== null) {
        let script: unknown
        try {
            script = (JSON.parse(pkg) as { scripts?: { test?: unknown } })
                .scripts?.test
        } catch {
            script = undefined
        }
        if (
            typeof script === 'string'
            && !NO_TEST_SCRIPT.test(script)
            && !found.some((entry) => entry.template === 'bun')
        )
            found.push({ template: 'bun', count: 1, files: ['package.json'] })
    }
    for (const entry of found) if (entry.template === 'bun') entry.template = js
    const chosen = found.toSorted((a, b) => b.count - a.count)[0]
    if (chosen) return chosen
    if (files.includes('flake.nix')) {
        const flake = await ctx.readFile(`${app.path}/flake.nix`)
        if (flake && /\bchecks\b/.test(flake))
            return { template: 'nix', count: 1, files: ['flake.nix'] }
    }
    return null
}

export const ciMissing: Detector = {
    id: 'ci/missing',
    watcher: 'ci',
    title: 'Repository with tests has a CI workflow',
    applies: () => true,
    async run(app, ctx) {
        if ((await workflowFiles(app, ctx)).length > 0) return []
        const tests = await findTests(app, ctx)
        if (!tests) return []
        const commands = COMMANDS[tests.template]
        return [
            {
                kind: 'missing',
                subject: 'workflows',
                severity: 'medium',
                title: 'Tests exist but no CI workflow runs them',
                detail: `${app.name} has ${tests.count} test ${tests.count === 1 ? 'file' : 'files'} and nothing under .github/workflows to run them.`,
                evidence: {
                    testCount: tests.count,
                    testFiles: tests.files.slice(0, 10),
                    template: tests.template,
                    commands,
                },
                fix: 'deterministic',
                recipe: workflowRecipe(tests.template),
            },
        ]
    },
}

export const ciNotRunning: Detector = {
    id: 'ci/not-running',
    watcher: 'ci',
    title: 'Workflows actually run',
    applies: () => true,
    async run(app, ctx) {
        const workflows = await workflowFiles(app, ctx)
        if (workflows.length === 0) return []
        if (!app.remote)
            return [
                {
                    kind: 'not-running',
                    subject: 'no-remote',
                    severity: 'medium',
                    title: 'Workflows exist but the repo has no remote',
                    detail: `${app.name} has ${workflows.length} workflow${workflows.length === 1 ? '' : 's'} that can never run: there is no origin to push to.`,
                    evidence: { workflows, reason: 'no-remote' },
                    fix: 'manual',
                },
            ]
        const repo = await githubRepo(app, ctx)
        if (!repo) return []
        if ((await commitsSince(app, ctx, NOT_RUNNING_DAYS)) === 0) return []
        const runs = await listRuns(ctx, repo, app.defaultBranch)
        const cutoff = ctx.now().getTime() - NOT_RUNNING_DAYS * DAY_MS
        if (runs.some((run) => Date.parse(run.createdAt) >= cutoff)) return []
        return [
            {
                kind: 'not-running',
                subject: 'no-recent-run',
                severity: 'medium',
                title: `No workflow run in ${NOT_RUNNING_DAYS} days despite new commits`,
                detail: `${app.name} has workflows and recent commits, but GitHub shows no run on ${app.defaultBranch} in ${NOT_RUNNING_DAYS} days.`,
                evidence: {
                    workflows,
                    reason: 'no-recent-run',
                    lastRun:
                        runs
                            .map((r) => r.createdAt)
                            .toSorted()
                            .pop() ?? null,
                },
                fix: 'manual',
            },
        ]
    },
}
