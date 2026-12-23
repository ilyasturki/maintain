import { changeOf } from '../src/api/change.ts'
import type { QueryEnv } from '../src/api/queries.ts'
import { afterEach, expect, test } from 'bun:test'
import { chmodSync, existsSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { readingsDone } from '../src/agent/allowance.ts'
import { claudeEngine } from '../src/agent/claude.ts'
import { endAgentRun, runRecorded, startAgentRun } from '../src/agent/record.ts'
import { recordAllowance, shareOf, spentToday } from '../src/core/allowance.ts'
import { realCtx } from '../src/core/ctx.ts'
import { openHome } from '../src/core/db.ts'
import { listAttempts } from '../src/core/attempts.ts'
import { getChange } from '../src/core/changes.ts'
import type { Detector } from '../src/core/detector.ts'
import { gitAt, spanProblem } from '../src/review/grounding.ts'
import type { Recipe } from '../src/core/recipe.ts'
import { getFinding } from '../src/core/finding.ts'
import { attemptFix } from '../src/fix/index.ts'
import { approve } from '../src/fix/intents.ts'
import { type World, makeWorld } from './fixkit.ts'
import { git, makeHome, makeRepo } from './kit.ts'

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

async function run(
    recipe: Recipe,
    detector = group,
    files: Record<string, string> = {},
) {
    world = await makeWorld({
        files: { good: 'old\n', bad: 'old\n', ...files },
        detectors: [detector(recipe)],
        config: '[verify]\ncommand = "sh test.sh"\n[policy]\nmode = "propose"\n',
    })
    await world.scanAll()
    const id = world.findingId(detector(recipe).id)
    const result = await attemptFix(world.env, id)
    const branch = listAttempts(world.db, id)[0]?.branch
    const changed = () =>
        git(
            world!.kept(),
            'diff',
            '--name-only',
            world!.app.defaultBranch,
            branch!,
        )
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

// Still reported after the update, for the package the security change holds.
const updates = (recipe: Recipe): Detector => ({
    id: 'deps/outdated',
    watcher: 'deps',
    title: 'building blocks are up to date',
    applies: () => true,
    async run(app, ctx) {
        const packages: { name: string; coveredBy: string | null }[] = []
        for (const name of ['good', 'bad'])
            if (!(await ctx.readFile(join(app.path, name)))?.startsWith('new'))
                packages.push({ name, coveredBy: null })
        packages.push({ name: 'held', coveredBy: 'lock' })
        return [
            {
                kind: 'outdated',
                subject: 'small',
                severity: 'info',
                title: 'Update 2 building blocks',
                detail: 'Newer versions exist.',
                evidence: { packages },
                fix: 'deterministic',
                recipe,
            },
        ]
    },
})

test('a small update goes on past a stuck member and a package held for security', async () => {
    const { result, id } = await run(
        {
            commands: [refused],
            each: [[set('good')], [refused]],
            allowedPaths: ['good', 'bad'],
        },
        updates,
    )
    expect(result.status).toBe('proposed')
    expect(getChange(world!.db, id).what).toBe('Update 1 building block')
})

test('an update the app moved under is made again instead of asking to refuse it', async () => {
    const { id } = await run({
        commands: [set('good'), set('bad')],
        allowedPaths: ['good', 'bad'],
    })
    const { repo, db, env, app } = world!
    repo.commit('feat: from elsewhere', { good: 'theirs\n' })
    repo.git(
        'push',
        '-q',
        repo.remotePath as string,
        `HEAD:${app.defaultBranch}`,
    )

    await approve(env, getFinding(db, id)!, app)
    expect(getFinding(db, id)).toMatchObject({
        state: 'open',
        hold: false,
        branch: null,
        intent: 'fix',
    })
    const redone = await attemptFix(env, id, { force: true })
    expect(redone.status).toBe('proposed')
    expect((await approve(env, getFinding(db, id)!, app)).status).toBe('done')
    expect(getFinding(db, id)?.state).toBe('merged')
})

const WRITES =
    'mkdir -p node_modules/x dist && echo {} > node_modules/x/package.json && echo a > dist/a.js\n'

test('what a run of the app’s checks writes is not the change, with no .gitignore', async () => {
    const { result, changed } = await run(
        { commands: [set('good'), set('bad')], allowedPaths: ['good', 'bad'] },
        group,
        { 'test.sh': WRITES },
    )
    expect(result.status).toBe('proposed')
    expect(changed()).toEqual(['bad', 'good'])
})

test('a new file is part of the change wherever it sits, and reaches a fresh clone', async () => {
    const paths = ['good', 'bad', 'vendor/helper.js', 'build/run.sh']
    const { result, changed, id } = await run(
        {
            commands: [
                set('good'),
                set('bad'),
                [
                    'sh',
                    '-c',
                    'mkdir vendor build && echo ok > vendor/helper.js && echo ok > build/run.sh',
                ],
            ],
            allowedPaths: paths,
        },
        group,
        { 'test.sh': 'test ! -e vendor || test -f vendor/helper.js\n' },
    )
    expect(result.status).toBe('proposed')
    expect(changed()).toEqual(paths.toSorted())
    const { db, env, app, repo } = world!
    expect((await approve(env, getFinding(db, id)!, app)).status).toBe('done')
    const clone = join(makeHome().path, 'fresh')
    repo.git('clone', '-q', repo.remotePath as string, clone)
    expect(existsSync(join(clone, 'vendor/helper.js'))).toBe(true)
})

test('a file the app needs and keeps out of its history fails the proof, and is named', async () => {
    const { result, id } = await run(
        {
            commands: [
                set('good'),
                set('bad'),
                ['sh', '-c', 'echo ok > local.cfg'],
            ],
            allowedPaths: ['good', 'bad'],
        },
        group,
        {
            '.gitignore': '*.cfg\n',
            'test.sh': 'grep -q old good || test -f local.cfg\n',
        },
    )
    expect(result.status).toBe('failed_gate')
    const proofs = listAttempts(world!.db, id)[0]!.proofs
    expect(proofs.find((p) => p.name === 'gate:proof')?.ok).toBe(false)
    expect(proofs.find((p) => p.name === 'left-out')?.detail).toContain(
        'local.cfg',
    )
    const env = { ...world!.env, version: '' } as unknown as QueryEnv
    expect((await changeOf(env, id)).technical.leftOut).toBe('local.cfg')
})

const at = (minute: number): string =>
    new Date(Date.UTC(2026, 5, 1, 10, minute)).toISOString()
test('a run’s share of the week is told from its own cost, once readings give the rate', () => {
    const db = openHome(makeHome().path)
    const read = (percent: number, minute: number): void =>
        recordAllowance(db, {
            engine: 'claude',
            span: 'week',
            usedPercent: percent,
            spentUsd: null,
            resetsAt: at(600),
            readAt: at(minute),
        })
    const ran = (usd: number, minute: number): number => {
        const id = startAgentRun(db, {
            appId: null as unknown as string,
            purpose: 'fix',
            engine: 'claude',
            model: 'haiku',
            at: at(minute),
        })
        endAgentRun(db, id, { at: at(minute), status: 'done', costUsd: usd })
        return id
    }
    read(10, 0)
    // Somebody else's use, with no run of ours, teaches nothing.
    read(20, 1)
    expect(shareOf(db, 'claude', 1)).toBeNull()
    const first = ran(0.5, 2)
    read(21, 3)
    expect(shareOf(db, 'claude', 1)).toBeNull()
    ran(1.5, 4)
    read(28, 5)
    expect(shareOf(db, 'claude', 0.5)).toBe(2)
    expect(
        db
            .query<{ share: number }, [number]>(
                'SELECT week_share AS share FROM agent_runs WHERE id = ?',
            )
            .get(first)?.share,
    ).toBe(2)
})

test('a stopped run waits for no reading and counts in the day’s amount', async () => {
    const home = makeHome().path
    const db = openHome(home)
    const bin = join(home, 'claude')
    writeFileSync(
        bin,
        `#!/bin/sh\ncase "$*" in *auth*) echo '{"loggedIn":true,"authMethod":"claude.ai","subscriptionType":"max"}' ;; */usage*) sleep 3; touch "$0.read" ;; *--version*) echo 2.0.0 ;; *) cat >/dev/null; echo '{"type":"system","subtype":"init","session_id":"s"}'; exec sleep 20 ;; esac\n`,
    )
    chmodSync(bin, 0o755)
    const stop = new AbortController()
    const engine = claudeEngine(realCtx({ quiet: true }), { bin })
    const env = {
        db,
        ctx: realCtx({ quiet: true }),
        home,
        engine,
        configDir: home,
        detectors: [],
        signal: stop.signal,
    }
    setTimeout(() => stop.abort(), 500)
    const stopped = await runRecorded(
        env,
        { appId: null as unknown as string, purpose: 'fix' },
        {
            cwd: home,
            prompt: 'x',
            schema: { type: 'object', properties: {} },
            access: 'read',
            model: 'haiku',
            budgetUsd: 2,
            timeoutMs: 20_000,
            graceMs: 100,
            network: false,
        },
    )
    // The reading asked for at the start is still going: the run did not wait for it.
    expect(existsSync(`${bin}.read`)).toBe(false)
    expect(stopped.ok).toBe(false)
    expect(stopped.costUsd).toBeGreaterThan(0)
    expect(spentToday(db, 'claude', new Date())).toBe(stopped.costUsd)
    await readingsDone()
    expect(existsSync(`${bin}.read`)).toBe(true)
}, 20_000)

test('a quote found at other lines is kept, with the right ones', async () => {
    const repo = makeRepo({
        files: { 'a.js': 'one\ntwo\nconst total = price * count\nfour\n' },
    })
    const atRepo = gitAt(realCtx({ quiet: true }), repo.path)
    const placed = async (quote: string, lineStart: number) => {
        const span = { file: 'a.js', lineStart, lineEnd: lineStart, quote }
        const reason = await spanProblem(atRepo, 'HEAD', new Map(), span)
        return reason ?? [span.lineStart, span.lineEnd]
    }
    expect(await placed('const total = price * count', 1)).toEqual([3, 3])
    expect(await placed('const total = price * count', 90)).toEqual([3, 3])
    expect(await placed('price * count four', 2)).toEqual([3, 4])
    expect(await placed('const nothing = here', 1)).toBe('quote')
})

test('a lockfile the update adds does not count its old holes as new ones', async () => {
    const reveals: Detector = {
        id: 'security/vuln',
        watcher: 'security',
        title: 'locked packages have no known problems',
        applies: () => true,
        async run(app, ctx) {
            if (!(await ctx.readFile(join(app.path, 'lock')))) return []
            return [
                {
                    kind: 'vuln',
                    subject: 'lock',
                    severity: 'high',
                    title: 'Close a security hole',
                    detail: 'A locked package has a known problem.',
                    evidence: { lockfile: 'lock' },
                    fix: 'manual',
                },
            ]
        },
    }
    const missing: Detector = {
        id: 'deps/lockfile-missing',
        watcher: 'deps',
        title: 'Manifests have a lockfile',
        applies: () => true,
        async run(app, ctx) {
            if (await ctx.readFile(join(app.path, 'lock'))) return []
            return [
                {
                    kind: 'lockfile-missing',
                    subject: 'package.json',
                    severity: 'medium',
                    title: 'No record of versions',
                    detail: 'No lockfile.',
                    evidence: {},
                    fix: 'deterministic',
                    recipe: {
                        commands: [set('lock')],
                        allowedPaths: ['lock'],
                    },
                },
            ]
        },
    }
    world = await makeWorld({
        files: { 'package.json': '{}\n' },
        detectors: [missing, reveals],
        config: '[verify]\ncommand = "sh test.sh"\n[policy]\nmode = "propose"\n',
    })
    await world.scanAll()
    const id = world.findingId('deps/lockfile-missing')
    expect((await attemptFix(world.env, id)).status).toBe('proposed')
})
