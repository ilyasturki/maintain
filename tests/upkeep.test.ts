import { afterEach, expect, test } from 'bun:test'
import { join } from 'node:path'
import { listAttempts } from '../src/core/attempts.ts'
import { getChange } from '../src/core/changes.ts'
import type { Detector } from '../src/core/detector.ts'
import { outputPatterns } from '../src/core/outputs.ts'
import type { Recipe } from '../src/core/recipe.ts'
import { attemptFix } from '../src/fix/index.ts'
import { type World, makeWorld } from './fixkit.ts'

let world: World | null = null
afterEach(() => {
    world?.cleanup()
    world = null
})

const set = (file: string): string[] => ['sh', '-c', `echo new > ${file}`]
const refused = ['sh', '-c', 'echo no such version >&2; exit 1']

// Two packages in one group, each a file that holds "new" once updated.
function group(recipe: Recipe): Detector {
    return {
        id: 'security/vuln',
        watcher: 'security',
        title: 'locked packages have no known problems',
        applies: () => true,
        async run(app, ctx) {
            const members: string[] = []
            for (const name of ['good', 'bad'])
                if (
                    !(await ctx.readFile(join(app.path, name)))?.startsWith(
                        'new',
                    )
                )
                    members.push(`${name} 1.0.0`)
            if (members.length === 0) return []
            return [
                {
                    kind: 'vuln',
                    subject: 'lock',
                    severity: 'high',
                    title: 'Close security holes in 2 building blocks',
                    detail: 'Two packages have known problems.',
                    evidence: { members },
                    fix: 'deterministic',
                    recipe,
                },
            ]
        },
    }
}

async function run(recipe: Recipe) {
    world = await makeWorld({
        files: { good: 'old\n', bad: 'old\n' },
        detectors: [group(recipe)],
        config: '[verify]\ncommand = "sh test.sh"\n[policy]\nmode = "propose"\n',
    })
    await world.scanAll()
    const id = world.findingId('security/vuln')
    const result = await attemptFix(world.env, id)
    const branch = listAttempts(world.db, id)[0]?.branch
    const changed = () =>
        world!.repo
            .git('diff', '--name-only', `${world!.app.defaultBranch}`, branch!)
            .trim()
            .split('\n')
    return { result, changed, id }
}

test('a package that cannot be updated does not hold back the rest of its group', async () => {
    const both = ['sh', '-c', 'exit 1']
    const { result, changed } = await run({
        commands: [both],
        each: [[set('good')], [refused]],
        allowedPaths: ['good', 'bad'],
    })
    expect(result.status).toBe('proposed')
    expect(changed()).toEqual(['good'])
})

test('a group where nothing can be updated says the update could not be installed', async () => {
    const { result, id } = await run({
        commands: [refused],
        each: [[refused], [refused]],
        allowedPaths: ['good', 'bad'],
    })
    expect(result.status).toBe('failed_gate')
    expect(getChange(world!.db, id).failure).toBe(
        'The update did not go through, so nothing was changed.',
    )
})

test('what installing and building write is not the change, with no .gitignore', async () => {
    const { result, changed } = await run({
        commands: [
            [
                'sh',
                '-c',
                'mkdir -p node_modules/x dist .next && echo {} > node_modules/x/package.json && echo a > dist/a.js && echo b > .next/b && echo new > good && echo new > bad',
            ],
        ],
        allowedPaths: ['good', 'bad'],
    })
    expect(result.status).toBe('proposed')
    expect(changed()).toEqual(['bad', 'good'])
})

test('a folder of that name the app keeps itself is still part of it', () => {
    const patterns = outputPatterns([
        'package.json',
        'build/run.sh',
        'web/package.json',
    ])
    expect(patterns).not.toContain('/build')
    expect(patterns).toContain('/dist')
    expect(patterns).toContain('/web/build')
    expect(patterns).not.toContain('/src/build')
})
