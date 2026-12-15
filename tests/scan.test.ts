import { expect, test } from 'bun:test'
import { realCtx, fakeCtx } from '../src/core/ctx.ts'
import { openDb } from '../src/core/db.ts'
import type { Detector } from '../src/core/detector.ts'
import { addApp } from '../src/core/registry.ts'
import { scan } from '../src/core/scan.ts'
import { noReadme } from '../src/detectors/hygiene/no-readme.ts'
import { makeRepo } from './kit.ts'

const snapshot = (db: ReturnType<typeof openDb>) => ({
    findings: db.query('SELECT * FROM findings ORDER BY id').all(),
    events: db.query('SELECT * FROM events ORDER BY id').all(),
})

test('two scans of an unchanged repo give the same findings table and no new events', async () => {
    const repo = makeRepo({ files: { 'package.json': '{}' } })
    const db = openDb(':memory:')
    const ctx = fakeCtx()
    const real = realCtx()
    const { app } = await addApp(db, real, repo.path)
    const scanCtx = { ...real, now: ctx.now }

    await scan(db, scanCtx, [app], { detectors: [noReadme] })
    const first = snapshot(db)
    expect(first.findings).toHaveLength(1)
    await scan(db, scanCtx, [app], { detectors: [noReadme] })
    expect(snapshot(db)).toEqual(first)
    expect(db.query('SELECT COUNT(*) AS n FROM runs').get()).toEqual({ n: 2 })
    repo.cleanup()
})

test('a finding resolves when a successful run stops reporting it, and comes back as reappeared', async () => {
    const repo = makeRepo({ files: { 'package.json': '{}' } })
    const db = openDb(':memory:')
    const real = realCtx()
    const { app } = await addApp(db, real, repo.path)
    await scan(db, real, [app], { detectors: [noReadme] })
    repo.commit('docs: readme', { 'README.md': '# hi' })
    await scan(db, real, [app], { detectors: [noReadme] })
    expect(db.query('SELECT state FROM findings').get()).toEqual({
        state: 'resolved',
    })
    repo.git('rm', '-q', 'README.md')
    repo.commit('docs: drop readme')
    await scan(db, real, [app], { detectors: [noReadme] })
    expect(db.query('SELECT state FROM findings').get()).toEqual({
        state: 'open',
    })
    const actions = db
        .query<{ action: string }, []>(
            'SELECT action FROM events WHERE finding_id IS NOT NULL ORDER BY id',
        )
        .all()
    expect(actions.map((a) => a.action)).toEqual([
        'detected',
        'resolved',
        'reappeared',
    ])
    repo.cleanup()
})

function broken(run: Detector['run']): Detector {
    return {
        id: 'hygiene/broken',
        watcher: 'hygiene',
        title: 'broken',
        applies: () => true,
        run,
    }
}

test('a detector that throws or times out records the error and resolves nothing', async () => {
    const repo = makeRepo()
    const db = openDb(':memory:')
    const real = realCtx()
    const { app } = await addApp(db, real, repo.path)
    const good = broken(async () => [
        {
            kind: 'k',
            subject: 's',
            severity: 'low',
            title: 't',
            detail: '',
            evidence: null,
            fix: 'none',
        },
    ])
    await scan(db, real, [app], { detectors: [good] })
    expect(db.query('SELECT state FROM findings').get()).toEqual({
        state: 'open',
    })

    const throwing = broken(async () => {
        throw new Error('boom')
    })
    const hanging = broken(() => new Promise(() => {}))
    const runs = [
        ...(await scan(db, fakeCtx(), [app], { detectors: [throwing] })),
        ...(await scan(db, fakeCtx(), [app], {
            detectors: [hanging],
            timeoutMs: 20,
        })),
    ]
    expect(runs.map((r) => [r.ok, r.error])).toEqual([
        [false, 'boom'],
        [false, 'hygiene/broken timed out after 20 ms'],
    ])
    expect(db.query('SELECT state FROM findings').get()).toEqual({
        state: 'open',
    })
    expect(db.query('SELECT ok, error FROM runs ORDER BY id').all()).toEqual([
        { ok: 1, error: null },
        { ok: 0, error: 'boom' },
        { ok: 0, error: 'hygiene/broken timed out after 20 ms' },
    ])
    repo.cleanup()
})

test('the watcher filter limits which detectors run', async () => {
    const repo = makeRepo()
    const db = openDb(':memory:')
    const real = realCtx()
    const { app } = await addApp(db, real, repo.path)
    const runs = await scan(db, real, [app], {
        detectors: [noReadme],
        watchers: ['security'],
    })
    expect(runs).toEqual([])
    repo.cleanup()
})

test('findings on a local-only side repo with no commit for 30 days are capped at info, other repos keep their severity', async () => {
    const real = realCtx()
    const later = { ...real, now: () => new Date(Date.now() + 40 * 86_400_000) }
    const quiet = makeRepo({ name: 'quiet' })
    const fresh = makeRepo({ name: 'fresh' })
    const db = openDb(':memory:')
    const a = (await addApp(db, real, quiet.path)).app
    const b = (await addApp(db, real, fresh.path)).app
    const loud: Detector = {
        id: 'hygiene/loud',
        watcher: 'hygiene',
        title: 'loud',
        applies: () => true,
        run: async () => [
            {
                kind: 'loud',
                subject: 'x',
                severity: 'medium',
                title: 't',
                detail: 'd',
                evidence: {},
                fix: 'none',
            },
        ],
    }
    await scan(db, later, [a], { detectors: [loud] })
    await scan(db, real, [b], { detectors: [loud] })
    const rows = db
        .query<{ app_id: string; severity: string; evidence: string }, []>(
            'SELECT app_id, severity, evidence FROM findings ORDER BY id',
        )
        .all()
    expect(rows.map((r) => r.severity)).toEqual(['info', 'medium'])
    expect(JSON.parse(rows[0]?.evidence ?? '{}')).toEqual({
        cappedFrom: 'medium',
    })
    quiet.cleanup()
    fresh.cleanup()
})
