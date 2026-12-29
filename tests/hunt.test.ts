import { afterEach, expect, test } from 'bun:test'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { setFreedom, setFocus } from '../src/core/registry.ts'
import { projectOf } from '../src/api/home.ts'
import { daemonLockPath } from '../src/daemon/lock.ts'
import { attemptFix } from '../src/fix/index.ts'
import { acquireLock } from '../src/fix/lock.ts'
import { jobSchedule } from '../src/review/schedule.ts'
import { planNext, reviewPlan } from '../src/review/due.ts'
import { planApp } from '../src/daemon/scan-phase.ts'
import { loadGlobalSettings } from '../src/daemon/global.ts'
import { reviewPhase } from '../src/review/phase.ts'
import { runReview } from '../src/review/run.ts'
import { listReviews } from '../src/review/store.ts'
import type { ReviewItem, ReviewKind } from '../src/review/types.ts'
import type { Focus, Freedom } from '../src/core/types.ts'
import { sandboxAvailable } from '../src/fix/sandbox.ts'
import { realCtx } from '../src/core/ctx.ts'
import { type Turn, scriptedEngine } from './scripted-engine.ts'
import { type World, makeWorld, noLicense, proofNames } from './fixkit.ts'
import { git } from './kit.ts'

const claudeBin = process.env.MAINTAIN_CLAUDE_BIN as string

const SUM = `export const total = (points: number[]): number =>
    points.reduce((sum, point) => sum + point, 1)
`
const FIRST = `export const first = (items: string[]): string =>
    items[0] ?? 'nothing yet'
`
const CHECK = {
    runtime: 'bun' as const,
    script: `import { total } from './src/total.ts'
process.exit(total([2, 3]) === 5 ? 0 : 3)
`,
}
const DAY = 86_400_000
const sandboxed = test.skipIf(
    !(await sandboxAvailable(realCtx({ quiet: true }))),
)

let world: World | null = null
afterEach(() => {
    process.env.MAINTAIN_CLAUDE_BIN = claudeBin
    world?.cleanup()
    world = null
})

async function setup(job: Focus, freedom: Freedom = 'ask'): Promise<World> {
    const w = await makeWorld({
        files: { 'src/total.ts': SUM, 'src/first.ts': FIRST },
        config: '[verify]\ncommand = "sh test.sh"\n',
        detectors: [noLicense],
    })
    world = w
    w.app = setFocus(w.db, w.ctx, w.app, job)
    w.app = setFreedom(w.db, w.ctx, w.app, freedom)
    return w
}

function answer(w: World, items: Partial<ReviewItem>[]): void {
    const recorded = JSON.parse(
        readFileSync(
            join(import.meta.dirname, 'fixtures/review/ideas.json'),
            'utf8',
        ),
    ) as object
    writeFileSync(
        join(w.stub.dir, 'items.json'),
        JSON.stringify({ ...recorded, structured_output: { items } }),
    )
    w.stub.mode('items')
}

const bug = (over: Partial<ReviewItem> = {}): Partial<ReviewItem> => ({
    kind: 'bugs',
    title: 'The total is one more than the points add up to.',
    why: 'Every customer is asked to pay one too many.',
    file: 'src/total.ts',
    lineStart: 2,
    lineEnd: 2,
    quote: 'points.reduce((sum, point) => sum + point, 1)',
    severity: 'high',
    size: 'small',
    ...over,
})

const idea = (
    title: string,
    over: Partial<ReviewItem> = {},
): Partial<ReviewItem> => ({
    kind: 'ideas',
    title,
    why: 'People could find things faster.',
    where: 'On the first page.',
    file: 'src/first.ts',
    lineStart: 2,
    lineEnd: 2,
    quote: "items[0] ?? 'nothing yet'",
    severity: 'info',
    size: 'small',
    ...over,
})

const hunt = (w: World, kind: ReviewKind) => runReview(w.env, w.app, kind)

const stored = (w: World) =>
    w.db
        .query<{ id: string; title: string; evidence: string }, []>(
            "SELECT id, title, evidence FROM findings WHERE watcher = 'review' ORDER BY rowid",
        )
        .all()

const schedule = (w: World, kind: ReviewKind) =>
    jobSchedule(w.db, w.app.id, kind, w.clock.at, 7 * DAY)

const later = (w: World, days: number) => {
    w.clock.at = new Date(w.clock.at.getTime() + days * DAY)
}

async function boxed(freedom: Freedom): Promise<World> {
    const w = await setup('fix', freedom)
    w.env.sandbox = undefined
    w.env.allowUnsandboxed = undefined
    return w
}

const write =
    (content: string): Turn =>
    async (_, hand) => {
        await hand('write', { path: 'src/total.ts', content })
        return {}
    }
const repair = write(SUM.replace('point, 1)', 'point, 0)'))
const comment = write(`${SUM}// looked\n`)

test("without the sandbox the AI's script is not run, whatever the owner allows", async () => {
    const w = await setup('fix')
    const mark = join(w.home.path, 'ran')
    answer(w, [
        bug({
            check: {
                runtime: 'bun',
                script: `await Bun.write(${JSON.stringify(mark)}, 'x'); process.exit(3)`,
            },
        }),
    ])
    await hunt(w, 'bugs')
    expect(existsSync(mark)).toBe(false)
    expect(stored(w).map((f) => 'check' in JSON.parse(f.evidence))).toEqual([
        false,
    ])
})

sandboxed(
    'a hunt keeps the bug its script shows, drops the one it disproves, and keeps only the lines of a broken script',
    async () => {
        const w = await boxed('ask')
        answer(w, [
            bug({ check: CHECK }),
            bug({
                title: 'An empty list shows nothing.',
                file: 'src/first.ts',
                quote: "items[0] ?? 'nothing yet'",
                check: { runtime: 'bun', script: 'process.exit(0)' },
            }),
            bug({
                title: 'The total ignores the currency.',
                lineStart: 1,
                lineEnd: 1,
                quote: 'export const total = (points: number[])',
                check: { runtime: 'bun', script: 'import "./missing.ts"' },
            }),
        ])
        const outcome = await hunt(w, 'bugs')
        expect(outcome.drops).toEqual({ refuted: 1 })
        expect(
            stored(w).map((f) => [f.title, 'check' in JSON.parse(f.evidence)]),
        ).toEqual([
            ['The total is one more than the points add up to.', true],
            ['The total ignores the currency.', false],
        ])
    },
)

async function fixed(freedom: Freedom, item: Partial<ReviewItem>) {
    const w = await boxed(freedom)
    answer(w, [item])
    await hunt(w, 'bugs')
    w.env.engine = scriptedEngine(repair)
    const id = stored(w)[0]?.id as string
    const result = await attemptFix(w.env, id)
    return { w, id, result }
}

sandboxed(
    'a bug whose script fails before the change and passes after it goes online alone',
    async () => {
        const { w, id, result } = await fixed('small', bug({ check: CHECK }))
        expect(result.status).toBe('merged')
        expect(proofNames(w.db, id).map((p) => p.name)).toContain('gate:bug')
        expect(w.online('src/total.ts')).toContain('sum + point, 0)')
        expect(
            git(w.repo.remotePath as string, 'ls-tree', '--name-only', 'main'),
        ).not.toContain('.bug-check')
    },
)

sandboxed(
    'the same bug waits for the owner under ask, and without a script under any freedom',
    async () => {
        const asked = await fixed('ask', bug({ check: CHECK }))
        expect(asked.result.status).toBe('proposed')
        asked.w.cleanup()
        const unproven = await fixed('everything', bug())
        expect(unproven.result.status).toBe('proposed')
        expect(unproven.result.reason).toContain(
            'never merged without the owner',
        )
    },
)

sandboxed(
    'a change that leaves the bug goes back to the AI, which can still repair it',
    async () => {
        const w = await boxed('small')
        answer(w, [bug({ check: CHECK })])
        await hunt(w, 'bugs')
        w.env.engine = scriptedEngine(comment, repair)
        const id = stored(w)[0]?.id as string
        expect((await attemptFix(w.env, id)).status).toBe('merged')
        const proofs = proofNames(w.db, id).map((p) => p.name)
        expect(proofs).toContain('try-again')
        expect(proofs.filter((name) => name === 'gate:bug')).toHaveLength(1)
    },
)

sandboxed('a change that leaves the bug is thrown away', async () => {
    const w = await boxed('small')
    answer(w, [bug({ check: CHECK })])
    await hunt(w, 'bugs')
    w.env.engine = scriptedEngine(comment)
    const result = await attemptFix(w.env, stored(w)[0]?.id as string)
    expect(result.status).toBe('failed_gate')
    expect(result.reason).toContain('the bug is still there')
})

test('a hunt runs when the job starts, weekly while bugs wait and the app changed, sooner with none left', async () => {
    const w = await setup('fix')
    expect(schedule(w, 'bugs').due).toBe(true)
    answer(w, [bug()])
    await hunt(w, 'bugs')
    later(w, 6)
    expect(schedule(w, 'bugs').due).toBe(false)
    later(w, 1)
    const due = schedule(w, 'bugs')
    expect(due.due).toBe(true)
    const unchanged = await runReview(w.env, w.app, 'bugs', {
        since: due.since,
    })
    expect(unchanged.status).toBe('unchanged')
    expect(schedule(w, 'bugs').due).toBe(false)
    expect(listReviews(w.db, w.app.id)).toHaveLength(1)

    w.db.query("UPDATE findings SET state = 'resolved'").run()
    later(w, 1)
    expect(schedule(w, 'bugs')).toMatchObject({ due: true })
    expect(schedule(w, 'bugs').since).toBeUndefined()
})

test('a hunt that found nothing waits longer each time', async () => {
    const w = await setup('fix')
    answer(w, [])
    for (const days of [14, 28, 28]) {
        await hunt(w, 'bugs')
        later(w, days - 1)
        expect(schedule(w, 'bugs').due).toBe(false)
        later(w, 1)
        expect(schedule(w, 'bugs').due).toBe(true)
    }
})

test('ideas stop at three waiting, stay small, and a refused one never returns', async () => {
    const w = await setup('build')
    answer(w, [
        idea('Search the list by name.'),
        idea('Sell a yearly plan with accounts.', { size: 'large' }),
        idea('Sort the list by date.', {
            lineStart: 1,
            lineEnd: 1,
            quote: 'export const first = (items: string[])',
        }),
    ])
    expect((await hunt(w, 'ideas')).drops).toEqual({ size: 1 })
    w.db
        .query(
            "UPDATE findings SET state = 'dismissed' WHERE title LIKE 'Sort%'",
        )
        .run()
    answer(w, [
        idea('Sort the list by date!', {
            file: 'src/total.ts',
            quote: 'points.reduce((sum, point) => sum + point, 1)',
        }),
        idea('Share the list with a friend.', {
            file: 'src/total.ts',
            lineStart: 1,
            lineEnd: 1,
            quote: 'export const total = (points: number[])',
        }),
        idea('Print the list.', {
            file: 'src/first.ts',
            lineStart: 1,
            lineEnd: 2,
            quote: '): string => items[0]',
        }),
        idea('Export the list as a file.', {
            file: 'src/total.ts',
            lineStart: 1,
            lineEnd: 2,
            quote: 'number => points',
        }),
    ])
    const second = await hunt(w, 'ideas')
    expect(second.kept).toBe(2)
    expect(second.drops).toEqual({ settled: 1, cap: 1 })
    later(w, 30)
    expect(schedule(w, 'ideas')).toMatchObject({
        due: false,
        detail: 'ideas are waiting for an answer',
    })
})

test('each job gets only its own look, and none past its part of the week', async () => {
    const w = await setup('maintain')
    const tick = () =>
        reviewPhase.run({
            db: w.db,
            ctx: w.ctx,
            home: w.env.home,
            configDir: w.env.configDir,
            detectors: w.detectors,
            stop: () => false,
            load: () => ({ load1: 0, cpus: 8 }),
        })
    process.env.MAINTAIN_CLAUDE_BIN = w.stub.bin
    answer(w, [])
    expect((await tick()).did).toEqual([])
    w.app = setFocus(w.db, w.ctx, w.app, 'fix')
    w.db
        .query(
            `INSERT INTO agent_runs (app_id, purpose, engine, model, started_at, week_share)
             VALUES (?, 'fix', 'claude', 'sonnet', ?, 60)`,
        )
        .run(w.app.id, w.clock.at.toISOString())
    expect((await tick()).did).toEqual([
        `${w.app.id}: it has used its share of the week`,
    ])
    later(w, 8)
    expect((await tick()).did).toEqual([
        `${w.app.id}: bugs ok, 0 kept, 0 dropped`,
    ])
    expect(listReviews(w.db, w.app.id).map((r) => r.kind)).toEqual(['bugs'])
})

test('the list of what comes next holds only the looks of the jobs', async () => {
    const w = await setup('build')
    const plan = reviewPlan(
        w.db,
        await planApp(
            w.ctx,
            w.app,
            w.env.configDir,
            await loadGlobalSettings(w.ctx, w.env.configDir),
            w.detectors,
        ),
        w.clock.at,
    )
    expect(planNext(w.db, [plan], w.clock.at, 1, 10)).toEqual([
        { appId: w.app.id, kind: 'ideas', date: w.clock.at.toISOString() },
    ])
})

test('an app whose look found nothing says so', async () => {
    const w = await setup('fix')
    const lock = acquireLock(daemonLockPath(w.env.home), new Date())
    answer(w, [])
    await hunt(w, 'bugs')
    const card = await projectOf({ ...w.env, version: 'TEST' }, w.app.id)
    lock?.release()
    expect(card.line).toContain('found nothing new')
})
