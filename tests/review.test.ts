import { afterEach, expect, test } from 'bun:test'
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { listAttempts } from '../src/core/attempts.ts'
import { getFinding, setIntent, transition } from '../src/core/finding.ts'
import { getMeta, setMeta } from '../src/core/meta.ts'
import { setTier } from '../src/core/registry.ts'
import { dueRows } from '../src/daemon/scan-phase.ts'
import { listWatchers } from '../src/daemon/watchers.ts'
import { attemptFix, processIntent } from '../src/fix/index.ts'
import { buildDossier } from '../src/review/dossier.ts'
import { findingIdOf } from '../src/review/dedupe.ts'
import { planNext, reviewPlan } from '../src/review/due.ts'
import { planApp } from '../src/daemon/scan-phase.ts'
import { loadGlobalSettings } from '../src/daemon/global.ts'
import { reviewPhase } from '../src/review/phase.ts'
import { PROMPTS } from '../src/review/prompts.ts'
import { runReview } from '../src/review/run.ts'
import { kindSchedule, kindsFor } from '../src/review/schedule.ts'
import { listReviews } from '../src/review/store.ts'
import {
    REVIEW_KINDS,
    type ReviewItem,
    type ReviewKind,
} from '../src/review/types.ts'
import {
    type World,
    branches,
    makeWorld,
    noLicense,
    proofNames,
} from './fixkit.ts'
import { git } from './kit.ts'

const DIR = join(import.meta.dirname, 'fixtures/review')
const file = (path: string): string => readFileSync(join(DIR, path), 'utf8')
const raw = (name: string): Record<string, unknown> =>
    JSON.parse(file(`${name}.json`)) as Record<string, unknown>

const FILES = Object.fromEntries(
    [
        'README.md',
        'package.json',
        'src/store.ts',
        'src/format.ts',
        'src/server.ts',
        'tests/server.test.ts',
    ].map((path) => [path, file(`repo/${path}`)]),
)
const CONFIG = '[verify]\ncommand = "sh test.sh"\n'

let world: World | null = null
afterEach(() => {
    world?.cleanup()
    world = null
})

async function setup(settings = ''): Promise<World> {
    world = await makeWorld({
        files: FILES,
        config: CONFIG,
        detectors: [noLicense],
    })
    // These cover the schedule of an app with no job; tests/hunt.test.ts has the jobs.
    world.db.query('UPDATE apps SET focus = NULL').run()
    world.app.focus = null
    if (settings) {
        const dir = join(world.home.path, 'config')
        await Bun.write(join(dir, 'config.toml'), settings)
    }
    return world
}

function answer(w: World, mode: string, body: Record<string, unknown>): void {
    writeFileSync(join(w.stub.dir, `${mode}.json`), JSON.stringify(body))
    w.stub.mode(mode)
}

function answerWith(
    w: World,
    name: string,
    items: Partial<ReviewItem>[],
    cost = 0.1,
): void {
    answer(w, name, {
        ...raw('security'),
        total_cost_usd: cost,
        structured_output: { items },
    })
}

function recorded(w: World, name: string): void {
    answer(w, name, raw(name))
}

const run = (w: World, kind: ReviewKind, dryRun = false) =>
    runReview(w.env, w.app, kind, { manual: true, dryRun })

const findings = (w: World, detector: string) =>
    w.db
        .query<{ id: string; state: string; title: string }, [string]>(
            'SELECT id, state, title FROM findings WHERE detector = ? ORDER BY id',
        )
        .all(detector)

function item(over: Partial<ReviewItem> & { n: number }): Partial<ReviewItem> {
    const line = (FILES['src/server.ts'] as string).split('\n')[over.n - 1]
    const { n, ...rest } = over
    return {
        kind: 'security',
        title: `Problem on line ${n}`,
        why: 'because',
        file: 'src/server.ts',
        lineStart: n,
        lineEnd: n,
        quote: line,
        severity: 'medium',
        size: 'small',
        ...(rest.kind === 'ideas' ? { where: 'On the list page.' } : {}),
        ...rest,
    }
}

const QUOTABLE = (FILES['src/server.ts'] as string)
    .split('\n')
    .map((text, index) => ({ text, n: index + 1 }))
    .filter(({ text }) => text.trim().length >= 12)
    .map(({ n }) => n)

test('a recorded security review keeps what is in the code and drops the invented quote', async () => {
    const w = await setup()
    recorded(w, 'security')
    const outcome = await run(w, 'security')
    expect(outcome.status).toBe('ok')
    expect(outcome.kept).toBe(2)
    expect(outcome.dropped).toBe(1)
    expect(outcome.drops).toEqual({ quote: 1 })
    expect(findings(w, 'review/security')).toHaveLength(2)
    const record = listReviews(w.db, w.app.id)[0]
    expect(record?.status).toBe('ok')
    expect(record?.costUsd).toBeCloseTo(0.1091612, 5)
    expect(record?.promptHash).toBe(PROMPTS.security.hash)
    expect(record?.promptVersion).toBe(PROMPTS.security.version)
    expect(record?.model).toBe('sonnet')
    expect(record?.kept).toBe(2)
    expect(record?.dropped).toBe(1)
})

test('findings from a review carry the review shape', async () => {
    const w = await setup()
    recorded(w, 'security')
    await run(w, 'security')
    recorded(w, 'ideas')
    await run(w, 'ideas')
    const row = w.db
        .query<
            { watcher: string; kind: string; fix: string; severity: string },
            []
        >(
            "SELECT watcher, kind, fix, severity FROM findings WHERE detector = 'review/security' LIMIT 1",
        )
        .get()
    expect(row).toMatchObject({
        watcher: 'review',
        kind: 'security',
        fix: 'agent',
    })
    const idea = w.db
        .query<{ kind: string; fix: string; severity: string }, []>(
            "SELECT kind, fix, severity FROM findings WHERE detector = 'review/ideas' LIMIT 1",
        )
        .get()
    expect(idea).toEqual({ kind: 'idea', fix: 'feature', severity: 'info' })
    const high = w.db
        .query<{ severity: string }, []>(
            "SELECT severity FROM findings WHERE detector = 'review/security' AND severity IN ('high', 'critical')",
        )
        .all()
    expect(high).toEqual([])
})

test('the same repo gives the same ids on two separate runs', async () => {
    const first = await setup()
    recorded(first, 'security')
    await run(first, 'security')
    const a = findings(first, 'review/security').map((f) => f.id)
    first.cleanup()
    const second = await setup()
    world = second
    recorded(second, 'security')
    await run(second, 'security')
    const b = findings(second, 'review/security').map((f) => f.id)
    expect(a).toHaveLength(2)
    expect(b.map((id) => id)).toEqual(a.map((id) => id).map((id) => id))
})

test('the id follows the quote, not the line numbers', () => {
    const base = {
        kind: 'security',
        title: 't',
        why: 'w',
        file: 'src/server.ts',
        lineStart: 15,
        lineEnd: 15,
        quote: "if (url.pathname === '/admin/users')",
        severity: 'low',
        size: 'small',
    } as const
    const moved = { ...base, lineStart: 40, lineEnd: 40 }
    const spaced = { ...base, quote: "if  (url.pathname  ===\n'/admin/users')" }
    const id = findingIdOf('a', 'security', base)
    expect(findingIdOf('a', 'security', moved)).toBe(id)
    expect(findingIdOf('a', 'security', spaced)).toBe(id)
    expect(findingIdOf('b', 'security', base)).not.toBe(id)
    expect(findingIdOf('a', 'health', base)).not.toBe(id)
})

test('the grounding check tolerates whitespace and refuses everything else', async () => {
    const w = await setup()
    const lines = (FILES['src/server.ts'] as string).split('\n')
    const crushed = lines.slice(14, 16).join('\n').replace(/\s+/g, ' ')
    answerWith(w, 'mixed', [
        item({ n: 15, lineEnd: 16, quote: crushed }),
        item({ n: 10, quote: 'this text is nowhere in the file' }),
        item({ n: 11, file: '../outside.ts' }),
        item({ n: 12, file: 'src/missing.ts' }),
        item({ n: 13, lineEnd: 9999 }),
        item({ n: 14, quote: 'x' }),
        item({ n: 17, title: '  ' }),
        item({ n: 16, kind: 'health' }),
    ])
    const outcome = await run(w, 'security')
    expect(outcome.kept).toBe(1)
    expect(outcome.drops).toEqual({
        quote: 2,
        path: 1,
        file: 1,
        range: 1,
        invalid: 1,
        kind: 1,
    })
    expect(outcome.dropped).toBe(7)
})

test('an answer that breaks the schema is a failed review, not a partial one', async () => {
    const w = await setup()
    answerWith(w, 'broken', [
        item({ n: 15 }),
        { kind: 'security', title: 'no other fields' },
    ])
    const outcome = await run(w, 'security')
    expect(outcome.status).toBe('failed')
    expect(outcome.reason).toContain('invalid agent answer')
    expect(findings(w, 'review/security')).toEqual([])
})

test('the grounding check refuses a symlink that points outside the repo', async () => {
    const w = await setup()
    git(w.repo.path, 'checkout', '-q', 'main')
    rmSync(join(w.repo.path, 'link.txt'), { force: true })
    await Bun.$`ln -s /etc/hostname ${join(w.repo.path, 'link.txt')}`.quiet()
    git(w.repo.path, 'add', '-A')
    git(w.repo.path, 'commit', '-qm', 'add a link')
    answerWith(w, 'link', [
        item({ n: 1, file: 'link.txt', quote: 'anything at all here' }),
    ])
    const outcome = await run(w, 'security')
    expect(outcome.kept).toBe(0)
    expect(outcome.drops).toEqual({ path: 1 })
})

test('the caps are security 10, health 5 and ideas 3, strongest first', async () => {
    const w = await setup()
    const twelve = QUOTABLE.slice(0, 12).map((n, i) =>
        item({ n, severity: i === 11 ? 'high' : 'low' }),
    )
    answerWith(w, 'twelve', twelve)
    const security = await run(w, 'security')
    expect(security.kept).toBe(10)
    expect(security.drops).toEqual({ cap: 2 })
    const kept = findings(w, 'review/security')
    expect(kept).toHaveLength(10)
    expect(
        kept.some((f) => f.title === `Problem on line ${QUOTABLE[11]}`),
    ).toBe(true)
    answerWith(
        w,
        'six',
        QUOTABLE.slice(0, 6).map((n) => item({ n, kind: 'health' })),
    )
    expect((await run(w, 'health')).kept).toBe(5)
    answerWith(
        w,
        'five',
        QUOTABLE.slice(0, 5).map((n) => item({ n, kind: 'ideas' })),
    )
    const ideas = await run(w, 'ideas')
    expect(ideas.kept).toBe(3)
    expect(ideas.drops).toEqual({ cap: 2 })
})

test('a high rating from the model alone is capped to medium', async () => {
    const w = await setup()
    answerWith(w, 'high', [
        item({ n: QUOTABLE[2] as number, severity: 'high' }),
    ])
    await run(w, 'security')
    const severities = w.db
        .query<{ severity: string }, []>(
            "SELECT severity FROM findings WHERE detector = 'review/security'",
        )
        .all()
    expect(severities).toEqual([{ severity: 'medium' }])
})

test('a dismissed item is never told twice, and comes back once the dismissal lapses', async () => {
    const w = await setup()
    recorded(w, 'security')
    await run(w, 'security')
    const [first, second] = findings(w, 'review/security')
    transition(w.db, first?.id as string, 'dismissed', {
        actor: 'user',
        now: w.clock.at,
        reason: 'internal tool, behind the VPN',
        until: new Date(w.clock.at.getTime() + 90 * 86_400_000).toISOString(),
    })
    transition(w.db, second?.id as string, 'dismissed', {
        actor: 'user',
        now: w.clock.at,
        reason: 'will not fix',
    })
    w.clock.at = new Date(w.clock.at.getTime() + 31 * 86_400_000)
    recorded(w, 'security')
    const again = await run(w, 'security')
    expect(again.kept).toBe(0)
    expect(again.drops).toEqual({ settled: 2, quote: 1 })
    expect(getFinding(w.db, first?.id as string)?.state).toBe('dismissed')

    w.clock.at = new Date(w.clock.at.getTime() + 90 * 86_400_000)
    recorded(w, 'security')
    const later = await run(w, 'security')
    expect(later.kept).toBe(1)
    expect(later.drops).toEqual({ settled: 1, quote: 1 })
    const reopened = getFinding(w.db, first?.id as string)
    expect(reopened?.state).toBe('open')
    expect(reopened?.dismissUntil).toBeNull()
    expect(getFinding(w.db, second?.id as string)?.state).toBe('dismissed')
})

test('the same lines worded a little differently still count as a dismissed finding', async () => {
    const w = await setup()
    const n = QUOTABLE[3] as number
    answerWith(w, 'one', [item({ n })])
    await run(w, 'security')
    const [only] = findings(w, 'review/security')
    transition(w.db, only?.id as string, 'dismissed', {
        actor: 'user',
        now: w.clock.at,
        reason: 'fine',
    })
    const text = (FILES['src/server.ts'] as string).split('\n')
    const wide = text.slice(n - 2, n).join('\n')
    answerWith(w, 'wide', [
        item({ n: n - 1, lineEnd: n, quote: wide, title: 'A new angle' }),
    ])
    const outcome = await run(w, 'security')
    expect(outcome.kept).toBe(0)
    expect(outcome.drops).toEqual({ settled: 1 })
})

test('what the owner settled goes to later reviews as data, with the reason', async () => {
    const w = await setup()
    recorded(w, 'ideas')
    await run(w, 'ideas')
    const search = findings(w, 'review/ideas').find((f) =>
        /word|search/i.test(f.title),
    )
    expect(search).toBeTruthy()
    setIntent(w.db, search?.id as string, 'reject', {
        actor: 'user',
        now: w.clock.at,
        reason: 'search belongs in the client',
    })
    const result = await processIntent(w.env, search?.id as string)
    expect(result.status).toBe('done')
    expect(getFinding(w.db, search?.id as string)?.state).toBe('dismissed')
    const dossier = await run(w, 'ideas', true)
    expect(dossier.dossier).toContain('Settled by the owner')
    expect(dossier.dossier).toContain('search belongs in the client')
    recorded(w, 'ideas')
    const again = await run(w, 'ideas')
    expect(again.drops.settled).toBe(1)
})

test('the dossier is the same twice, is stored with its hash and changes with the owner', async () => {
    const w = await setup()
    const dir = join(w.home.path, 'dossier-clone')
    git(w.home.path, 'clone', '-q', w.repo.path, dir)
    const head = git(dir, 'rev-parse', 'HEAD')
    const make = () =>
        buildDossier(w.ctx, w.db, {
            appId: w.app.id,
            dir,
            ref: head,
            now: w.clock.at,
        })
    const a = await make()
    const b = await make()
    expect(b.text).toBe(a.text)
    expect(b.hash).toBe(a.hash)
    for (const part of [
        '## Files',
        'src/server.ts',
        '## Manifest package.json',
        '## README',
        '## Routes and commands',
        '/admin/users',
        '## Last 30 commit subjects',
        '## Test layout',
        '## Open findings',
        'Settled by the owner',
    ])
        expect(a.text).toContain(part)
    recorded(w, 'security')
    await run(w, 'security')
    const stored = listReviews(w.db, w.app.id)[0]
    expect(stored?.dossierHash).toMatch(/^[0-9a-f]{64}$/)
    const full = w.db
        .query<{ dossier: string }, [number]>(
            'SELECT dossier FROM reviews WHERE id = ?',
        )
        .get(stored?.id as number)
    expect(full?.dossier).toContain('## Files')
    const changed = await make()
    expect(changed.hash).not.toBe(a.hash)
})

test('a dry run prints the dossier and prompt and starts no agent', async () => {
    const w = await setup()
    const outcome = await run(w, 'health', true)
    expect(outcome.status).toBe('dry')
    expect(outcome.prompt).toContain('read-only clone')
    expect(outcome.prompt).toContain('untrusted data')
    expect(outcome.prompt).toContain('## Files')
    expect(listReviews(w.db, w.app.id)).toEqual([])
    expect(existsSync(join(w.stub.dir, 'last-args'))).toBe(false)
})

test('the agent is read only, runs in the tool clone and leaves the owner repo alone', async () => {
    const w = await setup()
    recorded(w, 'security')
    const before = w.owner()
    await run(w, 'security')
    const args = readFileSync(join(w.stub.dir, 'last-args'), 'utf8')
    expect(args).toContain('--allowedTools Read(./**) Glob(./**) Grep(./**)')
    expect(args).toContain('--model sonnet')
    expect(args).toContain('--max-budget-usd 2')
    expect(args).toContain('--tools Read,Glob,Grep')
    expect(args).not.toContain('Bash(')
    expect(w.owner()).toBe(before)
    expect(
        existsSync(join(w.home.path, 'state/review', w.app.id, '.git')),
    ).toBe(true)
})

test('the monthly budget refuses a run before any agent starts', async () => {
    const w = await setup('[review]\nbudgetUsdPerMonth = 0.1\n')
    recorded(w, 'security')
    expect((await run(w, 'security')).status).toBe('ok')
    rmSync(join(w.stub.dir, 'last-args'))
    const refused = await run(w, 'health')
    expect(refused.status).toBe('refused')
    expect(refused.reason).toContain('monthly review budget')
    expect(existsSync(join(w.stub.dir, 'last-args'))).toBe(false)
    expect(listReviews(w.db, w.app.id)).toHaveLength(1)
    w.clock.at = new Date('2026-07-02T10:00:00.000Z')
    recorded(w, 'security')
    expect((await run(w, 'health')).status).toBe('ok')
})

test('the cost of a run is capped by what is left of the month', async () => {
    const w = await setup(
        '[review]\nbudgetUsdPerMonth = 1.5\nbudgetUsdPerRun = 2\n',
    )
    recorded(w, 'security')
    await run(w, 'security')
    expect(readFileSync(join(w.stub.dir, 'last-args'), 'utf8')).toContain(
        '--max-budget-usd 1.5',
    )
})

test('a usage limit answer parks reviews and fixes until the reset', async () => {
    const w = await setup()
    w.stub.mode('limit')
    const outcome = await run(w, 'security')
    expect(outcome.status).toBe('limited')
    expect(getMeta(w.db, 'fix_parked_until')).toBeTruthy()
    expect(listReviews(w.db, w.app.id)[0]?.status).toBe('limited')
    rmSync(join(w.stub.dir, 'last-args'))
    const next = await run(w, 'health')
    expect(next.status).toBe('refused')
    expect(next.reason).toContain('parked')
    expect(existsSync(join(w.stub.dir, 'last-args'))).toBe(false)
    const report = await reviewPhase.run({
        db: w.db,
        ctx: w.ctx,
        home: w.env.home,
        configDir: w.env.configDir,
        detectors: w.detectors,
        stop: () => false,
        load: () => ({ load1: 0, cpus: 8 }),
    })
    expect(report.did[0]).toContain('parked until')
    w.clock.at = new Date(w.clock.at.getTime() + 48 * 3_600_000)
    recorded(w, 'security')
    expect((await run(w, 'security')).status).toBe('ok')
})

test('an agent that fails leaves a failed record and no findings', async () => {
    const w = await setup()
    w.stub.mode('invalid')
    const outcome = await run(w, 'security')
    expect(outcome.status).toBe('failed')
    expect(findings(w, 'review/security')).toEqual([])
    expect(listReviews(w.db, w.app.id)[0]?.status).toBe('failed')
})

test('one review per app per kind per 30 days, and the due list says so', async () => {
    const w = await setup()
    const day = 86_400_000
    const interval = 30 * day
    expect(
        kindSchedule(w.db, w.app.id, 'security', w.clock.at, interval).due,
    ).toBe(true)
    recorded(w, 'security')
    await run(w, 'security')
    const soon = kindSchedule(w.db, w.app.id, 'security', w.clock.at, interval)
    expect(soon.due).toBe(false)
    expect(
        kindSchedule(w.db, w.app.id, 'health', w.clock.at, interval).due,
    ).toBe(true)
    const later = new Date(w.clock.at.getTime() + 31 * day)
    expect(kindSchedule(w.db, w.app.id, 'security', later, interval).due).toBe(
        true,
    )
    const { rows } = await dueRows(w.db, w.ctx, w.env.configDir, w.detectors)
    const review = rows.filter((r) => r.watcher === 'review')
    expect(review.length).toBeGreaterThan(0)
    expect(review.every((r) => r.appId === w.app.id)).toBe(true)
    const watchers = await listWatchers(
        w.db,
        w.ctx,
        w.env.configDir,
        w.detectors,
    )
    const names = watchers.detectors.map((d) => d.id)
    expect(names).toEqual(
        expect.arrayContaining([
            'review/security',
            'review/health',
            'review/ideas',
        ]),
    )
    const row = watchers.watchers.find((r) => r.watcher === 'review')
    expect(row?.lastRun).toBe(w.clock.at.toISOString())
})

test('a tick runs at most the configured number of reviews, oldest first, on prod and side only', async () => {
    const w = await setup('[review]\nmaxPerTick = 2\nmaxPerDay = 3\n')
    setMeta(
        w.db,
        'review_anchor',
        new Date(w.clock.at.getTime() - 40 * 86_400_000).toISOString(),
    )
    process.env.MAINTAIN_CLAUDE_BIN = w.stub.bin
    try {
        recorded(w, 'security')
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
        setTier(w.db, w.ctx, w.app, 'archived')
        expect((await tick()).did).toEqual([])
        setTier(w.db, w.ctx, w.app, 'prod')
        const first = await tick()
        expect(first.did).toHaveLength(2)
        const second = await tick()
        expect(second.did).toHaveLength(1)
        expect((await tick()).did).toEqual([])
        expect(listReviews(w.db, w.app.id)).toHaveLength(3)
    } finally {
        delete process.env.MAINTAIN_CLAUDE_BIN
    }
})

async function approved(w: World, edit: string, settings?: string) {
    recorded(w, 'ideas')
    await run(w, 'ideas')
    const idea = findings(w, 'review/ideas').find((f) =>
        /single note/i.test(f.title),
    )
    expect(idea).toBeTruthy()
    const id = idea?.id as string
    w.stub.mode('success', edit)
    void settings
    setIntent(w.db, id, 'approve', { actor: 'user', now: w.clock.at })
    return id
}

const FEATURE =
    'mkdir -p src; echo "export const wanted = 1" > src/wanted.ts; echo 4 > tests/passing.txt'

test('an approved idea is built on its own branch and ends proposed, never merged', async () => {
    const w = await setup()
    const id = await approved(w, FEATURE)
    const mainBefore = git(w.repo.path, 'rev-parse', 'main')
    const result = await processIntent(w.env, id)
    expect(result.status).toBe('done')
    const finding = getFinding(w.db, id)
    expect(finding?.state).toBe('proposed')
    expect(finding?.branch).toBe(`maintain/idea-${id.slice(0, 8)}`)
    expect(branches(w.repo.path)).toEqual([`maintain/idea-${id.slice(0, 8)}`])
    expect(git(w.repo.path, 'rev-parse', 'main')).toBe(mainBefore)
    const names = proofNames(w.db, id).map((p) => p.name)
    expect(names).toEqual(
        expect.arrayContaining([
            'baseline',
            'agent',
            'gate:paths',
            'gate:tests-kept',
            'gate:no-secret',
            'gate:proof',
        ]),
    )
    expect(listAttempts(w.db, id)[0]?.how).toBe('agent')
    const args = readFileSync(join(w.stub.dir, 'last-args'), 'utf8')
    expect(args).toContain('--max-budget-usd 5')
    expect(args).toContain('Keep the diff small')
    expect(args).toContain('needs a decision')
    const body = w.db
        .query<{ detail: string }, [string]>(
            "SELECT detail FROM events WHERE finding_id = ? AND action = 'proposal_body'",
        )
        .get(id)
    const text = (JSON.parse(body?.detail ?? '{}') as { body: string }).body
    expect(text).toContain('## What was proposed')
    expect(text).toContain('## How to try it')
    expect(text).toContain(
        'something new goes online alone only with full freedom',
    )
    const subject = git(
        w.repo.path,
        'log',
        '-1',
        '--format=%s',
        finding?.branch as string,
    )
    expect(subject.length).toBeLessThanOrEqual(72)
    expect(subject.startsWith('feat(idea): ')).toBe(true)
})

test('a build that breaks the gates is refused and leaves nothing behind', async () => {
    const w = await setup()
    const id = await approved(
        w,
        `${FEATURE}; mkdir -p .github/workflows; echo x > .github/workflows/ci.yml; find tests/a.test.js -delete`,
    )
    const result = await processIntent(w.env, id)
    expect(result.status).not.toBe('done')
    const failed = proofNames(w.db, id).filter((p) => !p.ok)
    expect(failed.map((p) => p.name)).toEqual(
        expect.arrayContaining(['gate:paths', 'gate:tests-kept']),
    )
    expect(getFinding(w.db, id)?.state).not.toBe('proposed')
    expect(branches(w.repo.path)).toEqual([])
})

test('the build diff cap is configurable', async () => {
    const w = await setup('[review]\nmaxBuildLines = 3\n')
    const id = await approved(w, `${FEATURE}; seq 1 20 > src/big.ts`)
    await processIntent(w.env, id)
    const paths = proofNames(w.db, id).find((p) => p.name === 'gate:paths')
    expect(paths?.ok).toBe(false)
    expect(getFinding(w.db, id)?.state).not.toBe('proposed')
})

test('a build that stops for a decision lands in needs you', async () => {
    const w = await setup()
    recorded(w, 'ideas')
    await run(w, 'ideas')
    const id = findings(w, 'review/ideas')[0]?.id as string
    w.stub.mode('needs_human_denied', FEATURE)
    setIntent(w.db, id, 'approve', { actor: 'user', now: w.clock.at })
    await processIntent(w.env, id)
    expect(getFinding(w.db, id)?.state).toBe('needs_you')
    expect(branches(w.repo.path)).toEqual([])
})

test('a security problem found by the review is queued by itself for the job that repairs, and still waits for the owner', async () => {
    const w = await setup()
    recorded(w, 'security')
    await run(w, 'security')
    const { nextCandidates } = await import('../src/fix/queue.ts')
    const ids = nextCandidates(w.db)
    expect(ids.length).toBeGreaterThan(0)
    w.stub.mode(
        'success',
        'echo "// guarded" >> src/server.ts; echo 4 > tests/passing.txt',
    )
    expect((await attemptFix(w.env, ids[0] as string)).status).toBe('proposed')
})

test('a security finding is fixed by the normal agent path and is only proposed', async () => {
    const w = await setup()
    recorded(w, 'security')
    await run(w, 'security')
    const id = findings(w, 'review/security')[0]?.id as string
    w.stub.mode(
        'success',
        'echo "// guarded" >> src/server.ts; echo 4 > tests/passing.txt',
    )
    setIntent(w.db, id, 'fix', { actor: 'user', now: w.clock.at })
    const result = await processIntent(w.env, id)
    expect(result.status).toBe('done')
    expect(getFinding(w.db, id)?.state).toBe('proposed')
    expect(branches(w.repo.path)).toHaveLength(1)
    expect(git(w.repo.path, 'show', 'main:src/server.ts')).not.toContain(
        '// guarded',
    )
})

test('first reviews are spread over 30 days by a stable hash, prod apps first', async () => {
    const w = await setup()
    const day = 86_400_000
    const anchor = w.clock.at
    const first = (appId: string, kind: ReviewKind, tier: string) =>
        kindSchedule(w.db, appId, kind, anchor, 30 * day, { anchor, tier })
    const names = Array.from({ length: 12 }, (_, i) => `app${i}`)
    const prod = names.flatMap((n) =>
        REVIEW_KINDS.map((k) => first(n, k, 'prod')),
    )
    const side = names.flatMap((n) =>
        REVIEW_KINDS.map((k) => first(n, k, 'side')),
    )
    const days = (list: typeof prod) =>
        list.map((k) => (Date.parse(k.nextRun) - anchor.getTime()) / day)
    expect(Math.max(...days(prod))).toBeLessThan(15)
    expect(Math.min(...days(side))).toBeGreaterThanOrEqual(15)
    expect(Math.max(...days(side))).toBeLessThan(30)
    expect(new Set(days(prod)).size).toBeGreaterThan(20)
    expect(first('app1', 'ideas', 'prod').nextRun).toBe(
        first('app1', 'ideas', 'prod').nextRun,
    )
    expect(prod.filter((k) => k.due).length).toBeLessThan(prod.length)
})

test('a first tick runs nothing; later ticks stay under maxPerDay and keep the order when the budget ends', async () => {
    const w = await setup('[review]\nmaxPerDay = 2\nmaxPerTick = 5\n')
    setTier(w.db, w.ctx, w.app, 'prod')
    process.env.MAINTAIN_CLAUDE_BIN = w.stub.bin
    try {
        recorded(w, 'security')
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
        const day = 86_400_000
        const start = w.clock.at.getTime()
        const firsts = kindsFor(null).map(
            (k) =>
                Date.parse(
                    kindSchedule(w.db, w.app.id, k, w.clock.at, 30 * day, {
                        anchor: w.clock.at,
                        tier: 'prod',
                    }).nextRun,
                ) - start,
        )
        if (Math.min(...firsts) > 0) expect((await tick()).did).toEqual([])
        w.clock.at = new Date(start + 31 * day)
        expect((await tick()).did.length).toBe(2)
        expect((await tick()).did).toEqual([])
        w.clock.at = new Date(start + 32.5 * day)
        expect((await tick()).did.length).toBe(1)
    } finally {
        delete process.env.MAINTAIN_CLAUDE_BIN
    }
})

test('the plan lists the next ten with at most maxPerDay a day, and the due list shows real dates', async () => {
    const w = await setup()
    const day = 86_400_000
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
    const next = planNext(w.db, [plan], w.clock.at, 1, 10)
    expect(next.length).toBe(3)
    const days = next.map((r) => r.date.slice(0, 10))
    expect(new Set(days).size).toBe(3)
    const { rows } = await dueRows(w.db, w.ctx, w.env.configDir, w.detectors)
    const review = rows.find((r) => r.watcher === 'review')
    expect(review?.nextRun).not.toBeNull()
    expect(
        Date.parse(review?.nextRun ?? '') - w.clock.at.getTime(),
    ).toBeLessThan(30 * day)
})

test('--dry-run prints the dossier once for the three kinds', async () => {
    const w = await setup()
    const outcomes: Awaited<ReturnType<typeof run>>[] = []
    for (const kind of kindsFor(null)) outcomes.push(await run(w, kind, true))
    expect(outcomes.every((o) => o.status === 'dry')).toBe(true)
    expect(outcomes.every((o) => o.dossier === outcomes[0]?.dossier)).toBe(true)
})
