import { afterAll, beforeAll, beforeEach, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { type Db, openDb } from '../src/core/db.ts'
import { getFinding, setIntent } from '../src/core/finding.ts'
import { watchDeploys } from '../src/fix/deploy-watch.ts'
import type { FixEnv } from '../src/fix/env.ts'
import { watchMerged } from '../src/fix/watch.ts'
import { PROD_DETECTORS } from '../src/detectors/prod/index.ts'
import { scan } from '../src/core/scan.ts'
import { queueImmediate } from '../src/notify/immediate.ts'
import { pending } from '../src/notify/outbox.ts'
import { buildDigest } from '../src/notify/digest.ts'
import { type FakeCtx, fakeCtx } from './kit.ts'
import { seedDb } from './seed.ts'

const START = '2026-03-02T00:00:00.000Z'
const MERGED = 'a'.repeat(40)
const CONFIG_DIR = '/cfg'

let server: Bun.Server<undefined>
let origin: string
let dir: string
let db: Db
let live: { sha: string; status: number }

beforeAll(() => {
    server = Bun.serve({
        port: 0,
        fetch(request) {
            const path = new URL(request.url).pathname
            if (path === '/api/version') return Response.json({ rev: live.sha })
            if (path === '/')
                return new Response(
                    '<html><title>Shop</title><body>welcome</body></html>',
                    {
                        status: live.status,
                        headers: { 'content-type': 'text/html' },
                    },
                )
            return new Response('missing', { status: 404 })
        },
    })
    origin = `http://localhost:${server.port}`
    dir = mkdtempSync(join(tmpdir(), 'maintain-deploy-'))
})
afterAll(async () => {
    await server.stop(true)
    rmSync(dir, { recursive: true, force: true })
})
beforeEach(() => {
    live = { sha: 'f'.repeat(40), status: 200 }
})

function rig(options: { version?: boolean; wait?: string } = {}) {
    const toml = [
        '[prod]',
        `networkProbe = "${origin}/probe"`,
        options.wait ?? '',
        '',
        '[prod.shop]',
        `urls = ["${origin}"]`,
        options.version === false ?
            ''
        :   'version = { path = "/api/version", key = "rev", compare = "sha" }',
    ].join('\n')
    const base = fakeCtx({
        now: START,
        configDir: CONFIG_DIR,
        files: { [`${CONFIG_DIR}/config.toml`]: toml },
    })
    const ctx = {
        ...base,
        fetch: (input: string | URL | Request, init?: RequestInit) =>
            fetch(input, init),
    } as FakeCtx
    db = openDb(join(dir, `d-${Math.random()}.db`))
    const [id] = seedDb(db, {
        apps: [{ id: 'shop', tier: 'prod', remote: 'acme/shop' }],
        findings: [
            {
                app: 'shop',
                state: 'merged',
                title: 'Update left-pad',
                mergedSha: MERGED,
                mergedAlone: true,
                mergedAt: START,
            },
        ],
    }) as [string]
    const env: FixEnv = {
        db,
        ctx,
        home: dir,
        configDir: CONFIG_DIR,
        detectors: PROD_DETECTORS,
    }
    return { env, ctx, id }
}

const MIN = 60_000
const run = async (env: FixEnv, ctx: FakeCtx, minutes = 1) => {
    ctx.advance(minutes * MIN)
    return (await watchDeploys(env))[0]
}

test('the watch waits every tick, then verifies once production shows the merge and is healthy', async () => {
    const { env, ctx, id } = rig()
    for (let i = 0; i < 5; i++)
        expect((await run(env, ctx))?.outcome).toBe('waiting')
    live.sha = MERGED
    const done = await run(env, ctx)
    expect(done?.outcome).toBe('verified')
    expect(done?.detail).toBe(
        `deploy of shop verified: ${MERGED.slice(0, 7)} is live and healthy`,
    )
    expect(await run(env, ctx)).toBeUndefined()
    expect(getFinding(db, id)?.state).toBe('merged')
    const digest = buildDigest(db, { cursor: 0, sinceIso: null, baseUrl: null })
    expect(JSON.stringify(digest)).toContain('is online and your site works')
    db.close()
})

test('a descendant of the merged commit counts as showing the merge', async () => {
    const { env, ctx } = rig()
    live.sha = 'c'.repeat(40)
    expect((await run(env, ctx))?.outcome).toBe('waiting')
    db.close()
})

test('production unhealthy after showing the version needs the owner, with one push and the undo command, and never reverts', async () => {
    const { env, ctx, id } = rig()
    live.sha = MERGED
    live.status = 500
    expect((await run(env, ctx))?.outcome).toBe('waiting')
    expect((await run(env, ctx))?.outcome).toBe('waiting')
    const last = await run(env, ctx)
    expect(last?.outcome).toBe('unhealthy')
    const finding = getFinding(db, id)
    expect(finding?.state).toBe('needs_you')
    const result = queueImmediate(db, {
        cursor: 0,
        now: ctx.now(),
        baseUrl: null,
        tierOf: () => 'prod',
    })
    expect(result.queued).toBe(1)
    const [push] = pending(db)
    expect(push?.message.body).toStartWith(
        'Your site does not work as it should since this change: ',
    )
    expect(push?.message.body).toEndWith(' You can undo it on its page.')
    expect(await watchDeploys(env)).toEqual([])
    expect(
        env.db
            .query("SELECT COUNT(*) AS n FROM events WHERE action = 'reverted'")
            .get(),
    ).toEqual({ n: 0 })
    expect(() =>
        setIntent(db, id, 'undo', { actor: 'user', now: ctx.now() }),
    ).not.toThrow()
    db.close()
})

test('a blip that heals before the third tick is not reported', async () => {
    const { env, ctx, id } = rig()
    live.sha = MERGED
    live.status = 500
    expect((await run(env, ctx))?.outcome).toBe('waiting')
    live.status = 200
    expect((await run(env, ctx))?.outcome).toBe('verified')
    expect(getFinding(db, id)?.state).toBe('merged')
    db.close()
})

test('a merge that never shows gives one low finding that resolves itself', async () => {
    const { env, ctx, id } = rig({ wait: 'deployWaitMinutes = 10' })
    for (let i = 0; i < 9; i++)
        expect((await run(env, ctx))?.outcome).toBe('waiting')
    expect((await run(env, ctx, 2))?.outcome).toBe('late')
    const options = { detectors: PROD_DETECTORS, watchers: ['prod' as const] }
    ctx.scheduled = true
    await scan(db, ctx, [appRow()], options)
    const open = () =>
        db
            .query(
                "SELECT title, severity FROM findings WHERE detector = 'prod/deploy' AND state = 'open'",
            )
            .all()
    expect(open()).toEqual([
        {
            title: 'Merged but not deployed yet: Update left-pad',
            severity: 'low',
        },
    ])
    expect(getFinding(db, id)?.state).toBe('merged')
    live.sha = MERGED
    ctx.advance(10 * MIN)
    await scan(db, ctx, [appRow()], options)
    expect(open()).toEqual([])
    db.close()
})

test('an app without a version endpoint keeps today’s behaviour', async () => {
    const { env, ctx } = rig({ version: false })
    expect(await run(env, ctx)).toBeUndefined()
    expect(await watchMerged({ ...env, claudeBin: undefined })).toEqual([])
    db.close()
})

function appRow() {
    return db
        .query(
            `SELECT id, name, path, remote, default_branch AS defaultBranch, stacks, tier, policy, paused, added_at AS addedAt FROM apps WHERE id = 'shop'`,
        )
        .get() as never
}
