import type { Ctx } from '../../core/ctx.ts'
import type { Detector } from '../../core/detector.ts'
import type { Recipe } from '../../core/recipe.ts'
import type { App } from '../../core/registry.ts'
import { DAY_MS, githubRepo, listRuns } from './gh.ts'
import { commitsSince, trackedFiles, workflowFiles } from './repo.ts'
import { buildWorkflow, SETUP, type Step } from './workflow.ts'

const NO_TEST_SCRIPT = /no test specified/i
const NOT_RUNNING_DAYS = 60
const SCRIPTS = ['check', 'lint', 'typecheck', 'test']
const E2E_PATH = /(?:^|\/)(?:e2e|end-to-end)(?:\/|$)|\.e2e\./
const E2E_SCRIPT = /playwright|cypress|e2e/i
const JS_TEST = /(?:^|\/)[^/]+\.(?:test|spec)\.[cm]?[jt]sx?$/
const PY_TEST = /(?:^|\/)(?:test_[^/]+|[^/]+_test)\.py$/
const LOCKS: [string, 'bun' | 'npm' | 'pnpm' | 'yarn'][] = [
    ['bun.lock', 'bun'],
    ['bun.lockb', 'bun'],
    ['package-lock.json', 'npm'],
    ['pnpm-lock.yaml', 'pnpm'],
    ['yarn.lock', 'yarn'],
]

export type Template = 'bun' | 'node' | 'nix' | 'go' | 'rust' | 'python'

export function workflowRecipe(steps: Step[]): Recipe {
    return {
        writes: [
            { path: '.github/workflows/ci.yml', content: buildWorkflow(steps) },
        ],
        commands: [],
        allowedPaths: ['.github/workflows/*.yml'],
    }
}

type Plan = {
    templates: Template[]
    steps: Step[]
    commands: string[]
    leftOut: string[]
    testFiles: string[]
    tests: number
}

function parseScripts(text: string | null): Record<string, string> {
    if (text === null) return {}
    try {
        const scripts = (JSON.parse(text) as { scripts?: unknown }).scripts
        if (typeof scripts !== 'object' || scripts === null) return {}
        return Object.fromEntries(
            Object.entries(scripts).filter(
                (entry): entry is [string, string] =>
                    typeof entry[1] === 'string',
            ),
        )
    } catch {
        return {}
    }
}

function jsPlan(
    plan: Plan,
    files: string[],
    scripts: Record<string, string>,
    jsTests: string[],
    jsAll: number,
): void {
    const lock = LOCKS.find(([name]) => files.includes(name))
    const pm = lock?.[1] ?? 'npm'
    const usable = (name: string): boolean => {
        const script = scripts[name]
        if (script === undefined) return false
        if (name === 'test' && NO_TEST_SCRIPT.test(script)) return false
        if (E2E_SCRIPT.test(script)) {
            plan.leftOut.push(`script ${name} runs end-to-end tests`)
            return false
        }
        return true
    }
    const check = usable('check') ? (scripts.check as string) : ''
    const names = SCRIPTS.filter(
        (name) =>
            usable(name)
            && (name === 'check' || !new RegExp(`\\b${name}\\b`).test(check)),
    )
    for (const name of Object.keys(scripts))
        if (/e2e/i.test(name) && !SCRIPTS.includes(name))
            plan.leftOut.push(`script ${name} runs end-to-end tests`)
    const hasTestScript =
        scripts.test !== undefined && !NO_TEST_SCRIPT.test(scripts.test)
    if (hasTestScript && jsAll === 0) {
        plan.tests++
        plan.testFiles.push('package.json')
    }
    if (!hasTestScript && jsTests.length > 0) {
        if (pm === 'bun') names.push('bun-test')
        else
            plan.leftOut.push(
                `${jsTests.length} test files, and package.json has no test script`,
            )
    }
    if (names.length === 0) return
    const setup: Step[] =
        pm === 'bun' ?
            [{ uses: SETUP.bun }, { run: 'bun install --frozen-lockfile' }]
        : pm === 'npm' ?
            [
                { uses: SETUP.node, with: { 'node-version': 'lts/*' } },
                { run: lock ? 'npm ci' : 'npm install' },
            ]
        : pm === 'pnpm' ?
            [
                { uses: SETUP.node, with: { 'node-version': 'lts/*' } },
                { run: 'corepack enable' },
                { run: 'pnpm install --frozen-lockfile' },
            ]
        :   [
                { uses: SETUP.node, with: { 'node-version': 'lts/*' } },
                { run: 'corepack enable' },
                { run: 'yarn install' },
            ]
    const runs = names.map((name) =>
        name === 'bun-test' ? 'bun test' : `${pm} run ${name}`,
    )
    plan.templates.push(pm === 'bun' ? 'bun' : 'node')
    plan.steps.push(...setup, ...runs.map((run) => ({ run })))
    plan.commands.push(...setup.flatMap((s) => (s.run ? [s.run] : [])), ...runs)
}

async function planFor(app: App, ctx: Ctx): Promise<Plan | null> {
    const files = (await trackedFiles(app, ctx)).filter(
        (file) => !file.includes('node_modules/'),
    )
    const plan: Plan = {
        templates: [],
        steps: [],
        commands: [],
        leftOut: [],
        testFiles: [],
        tests: 0,
    }
    const flake =
        files.includes('flake.nix') ?
            await ctx.readFile(`${app.path}/flake.nix`)
        :   null
    if (flake && /\bchecks\b/.test(flake)) {
        return {
            ...plan,
            templates: ['nix'],
            steps: [{ uses: SETUP.nix }, { run: 'nix flake check' }],
            commands: ['nix flake check'],
            testFiles: ['flake.nix'],
            tests: 1,
        }
    }
    const tests = (pattern: RegExp) => files.filter((f) => pattern.test(f))
    const jsAll = tests(JS_TEST)
    const jsE2e = jsAll.filter((f) => E2E_PATH.test(f))
    const jsTests = jsAll.filter((f) => !E2E_PATH.test(f))
    const goTests = tests(/_test\.go$/)
    const rustTests = tests(/^tests\/[^/]+\.rs$/)
    const pyTests = tests(PY_TEST)
    plan.testFiles = [...jsAll, ...goTests, ...rustTests, ...pyTests]
    plan.tests = plan.testFiles.length
    if (jsE2e.length > 0)
        plan.leftOut.push(`${jsE2e.length} end-to-end test files`)

    const pkg =
        files.includes('package.json') ?
            parseScripts(await ctx.readFile(`${app.path}/package.json`))
        :   {}
    if (files.includes('package.json'))
        jsPlan(plan, files, pkg, jsTests, jsAll.length)

    const goDirs = [
        ...new Set(
            goTests.map((file) => {
                let dir =
                    file.includes('/') ?
                        file.slice(0, file.lastIndexOf('/'))
                    :   ''
                while (
                    !files.includes(dir === '' ? 'go.mod' : `${dir}/go.mod`)
                ) {
                    if (dir === '') return null
                    dir =
                        dir.includes('/') ?
                            dir.slice(0, dir.lastIndexOf('/'))
                        :   ''
                }
                return dir
            }),
        ),
    ].filter((dir): dir is string => dir !== null)
    for (const dir of goDirs.toSorted()) {
        const mod = dir === '' ? 'go.mod' : `${dir}/go.mod`
        const test =
            dir === '' ?
                { run: 'go test ./...' }
            :   { run: 'go test ./...', dir }
        plan.templates.push('go')
        plan.steps.push(
            { uses: SETUP.go, with: { 'go-version-file': mod } },
            test,
        )
        plan.commands.push(
            dir === '' ? 'go test ./...' : `go test ./... (in ${dir})`,
        )
    }
    if (files.includes('Cargo.toml') && rustTests.length > 0) {
        plan.templates.push('rust')
        plan.steps.push(
            { uses: SETUP.rust, with: { toolchain: 'stable' } },
            { run: 'cargo test' },
        )
        plan.commands.push('cargo test')
    }
    if (pyTests.length > 0) {
        const install =
            files.includes('pyproject.toml') ? 'pip install . pytest'
            : files.includes('requirements.txt') ?
                'pip install -r requirements.txt pytest'
            :   'pip install pytest'
        plan.templates.push('python')
        plan.steps.push(
            { uses: SETUP.python, with: { 'python-version': '3.x' } },
            { run: install },
            { run: 'pytest' },
        )
        plan.commands.push(install, 'pytest')
    }
    if (plan.commands.length === 0 || plan.tests === 0) return null
    return plan
}

export const ciMissing: Detector = {
    id: 'ci/missing',
    watcher: 'ci',
    title: 'Repository with tests has a CI workflow',
    applies: () => true,
    async run(app, ctx) {
        if ((await workflowFiles(app, ctx)).length > 0) return []
        const plan = await planFor(app, ctx)
        if (!plan) return []
        const count = plan.tests
        return [
            {
                kind: 'missing',
                subject: 'workflows',
                severity: 'medium',
                title: 'Tests exist but no CI workflow runs them',
                detail: `${app.name} has ${count} test ${count === 1 ? 'file' : 'files'} and nothing under .github/workflows to run them.`,
                evidence: {
                    testCount: count,
                    testFiles: plan.testFiles.slice(0, 10),
                    template: plan.templates[0] as Template,
                    commands: plan.commands,
                    leftOut: [...new Set(plan.leftOut)],
                },
                fix: 'deterministic',
                recipe: workflowRecipe(plan.steps),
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
