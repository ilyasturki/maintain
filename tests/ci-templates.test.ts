import { afterEach, expect, test } from 'bun:test'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { ciMissing } from '../src/detectors/ci/missing.ts'
import { attemptFix } from '../src/fix/index.ts'
import { appOf, ghCtx } from './gh-kit.ts'
import { type World, makeWorld, staleVersion } from './fixkit.ts'
import { type Repo, makeRepo } from './kit.ts'

const NOW = '2026-03-10T12:00:00.000Z'
const repos: Repo[] = []
let world: World | null = null
afterEach(() => {
    for (const r of repos.splice(0)) r.cleanup()
    world?.cleanup()
    world = null
})

async function missing(files: Record<string, string>) {
    const r = makeRepo({ files })
    repos.push(r)
    const [finding] = await ciMissing.run(
        appOf(r, { remote: null }),
        ghCtx(NOW),
    )
    return finding
}

const workflowOf = (finding: Awaited<ReturnType<typeof missing>>): string =>
    finding?.recipe?.writes?.[0]?.content ?? ''

test('a repo with a flake that defines checks gets nix flake check and nothing else', async () => {
    const f = await missing({
        'flake.nix': '{ checks.x86_64-linux.a = 1; }',
        'package.json': JSON.stringify({ scripts: { test: 'vitest run' } }),
        'bun.lock': '',
        'a.test.ts': '',
    })
    expect(f?.evidence).toMatchObject({
        template: 'nix',
        commands: ['nix flake check'],
    })
    const text = workflowOf(f)
    expect(text).toContain('run: nix flake check')
    expect(text).not.toContain('bun install')
    expect(f?.recipe?.commands).toEqual([])
})

test('scripts come from package.json in order, with the runner the lockfile names', async () => {
    const f = await missing({
        'package.json': JSON.stringify({
            scripts: {
                check: 'svelte-check',
                lint: 'oxlint',
                test: 'vitest run',
                'test:e2e': 'node scripts/test-e2e.ts',
            },
        }),
        'bun.lock': '',
        'src/a.test.ts': '',
        'tests/e2e/a.spec.ts': '',
    })
    expect(f?.evidence).toMatchObject({
        template: 'bun',
        commands: [
            'bun install --frozen-lockfile',
            'bun run check',
            'bun run lint',
            'bun run test',
        ],
    })
    const left = (f!.evidence as { leftOut: string[] }).leftOut
    expect(left).toContain('1 end-to-end test files')
    expect(left).toContain('script test:e2e runs end-to-end tests')
    expect(workflowOf(f)).not.toContain('bun test')
    expect(workflowOf(f)).not.toContain('e2e')
})

test('scripts a check script already runs are not run twice, npm and pnpm get their own runner', async () => {
    const f = await missing({
        'package.json': JSON.stringify({
            scripts: {
                check: 'npm run lint && npm run test',
                lint: 'x',
                test: 'y',
            },
        }),
        'package-lock.json': '',
        'a.test.js': '',
    })
    expect(f?.evidence).toMatchObject({
        template: 'node',
        commands: ['npm ci', 'npm run check'],
    })
    const p = await missing({
        'package.json': JSON.stringify({ scripts: { test: 'vitest' } }),
        'pnpm-lock.yaml': '',
        'a.test.js': '',
    })
    expect((p!.evidence as { commands: string[] }).commands).toEqual([
        'corepack enable',
        'pnpm install --frozen-lockfile',
        'pnpm run test',
    ])
})

test('a repo whose only tests are e2e runs what exists and says what it left out, or nothing when nothing exists', async () => {
    const f = await missing({
        'package.json': JSON.stringify({
            scripts: { lint: 'oxlint', 'test:e2e': 'playwright test' },
        }),
        'bun.lock': '',
        'tests/e2e/a.spec.ts': '',
    })
    expect((f!.evidence as { commands: string[] }).commands).toEqual([
        'bun install --frozen-lockfile',
        'bun run lint',
    ])
    expect(f?.evidence).toMatchObject({
        leftOut: [
            '1 end-to-end test files',
            'script test:e2e runs end-to-end tests',
        ],
    })
    expect(
        await missing({
            'package.json': JSON.stringify({
                scripts: { 'test:e2e': 'playwright test' },
            }),
            'bun.lock': '',
            'tests/e2e/a.spec.ts': '',
        }),
    ).toBeUndefined()
})

test('go tests in a subdirectory run there with that go.mod', async () => {
    const f = await missing({
        'contact/go.mod': 'module x',
        'contact/a_test.go': '',
    })
    const parsed = Bun.YAML.parse(workflowOf(f)) as {
        jobs: { test: { steps: Record<string, unknown>[] } }
    }
    const steps = parsed.jobs.test.steps
    expect(steps[1]).toMatchObject({
        with: { 'go-version-file': 'contact/go.mod' },
    })
    expect(steps[2]).toMatchObject({
        run: 'go test ./...',
        'working-directory': 'contact',
    })
})

test('the written workflow is valid YAML with pinned actions and read-only permissions', async () => {
    const f = await missing({
        'Cargo.toml': '',
        'tests/it.rs': '',
        'pyproject.toml': '',
        'tests/test_a.py': '',
    })
    const parsed = Bun.YAML.parse(workflowOf(f)) as {
        permissions: unknown
        jobs: { test: { steps: { uses?: string; run?: string }[] } }
    }
    expect(parsed.permissions).toEqual({ contents: 'read' })
    for (const step of parsed.jobs.test.steps)
        if (step.uses) expect(step.uses).toMatch(/@[0-9a-f]{40}$/)
    const runs = parsed.jobs.test.steps.flatMap((s) => (s.run ? [s.run] : []))
    expect(runs).toEqual(['cargo test', 'pip install . pytest', 'pytest'])
})

test('the fix runner writes the recipe files before its commands and merges them', async () => {
    world = await makeWorld({
        detectors: [
            staleVersion({
                writes: [{ path: 'VERSION', content: '1.0.1\n' }],
                commands: [],
                allowedPaths: ['VERSION'],
            }),
        ],
    })
    await world.scanAll()
    const id = world.findingId()
    const result = await attemptFix(world.env, id)
    expect(result.status).toBe('merged')
    expect(world.repo.git('show', 'HEAD:VERSION')).toBe('1.0.1')
})

test('a recipe that writes outside the repository is refused', async () => {
    world = await makeWorld({
        detectors: [
            staleVersion({
                writes: [{ path: '../escape.txt', content: 'x' }],
                commands: [],
                allowedPaths: ['VERSION'],
            }),
        ],
    })
    await world.scanAll()
    const result = await attemptFix(world.env, world.findingId())
    expect(result.status).not.toBe('merged')
    expect(existsSync(join(world.repo.path, '..', 'escape.txt'))).toBe(false)
    expect(readFileSync(join(world.repo.path, 'VERSION'), 'utf8')).toBe(
        '1.0.0\n',
    )
})
