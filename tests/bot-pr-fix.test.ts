import { afterEach, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { actTogether } from '../src/api/actions.ts'
import { homeOf } from '../src/api/home.ts'
import type { QueryEnv } from '../src/api/queries.ts'
import { REDO } from '../src/fix/stuck.ts'
import { listAttempts } from '../src/core/attempts.ts'
import { getChange } from '../src/core/changes.ts'
import { getFinding, setIntent } from '../src/core/finding.ts'
import { runEventsAfter } from '../src/core/live.ts'
import { setRules } from '../src/core/registry.ts'
import type { Detector } from '../src/core/detector.ts'
import { ciBotPr } from '../src/detectors/ci/pulls.ts'
import { evidenceLines } from '../src/cli/run.ts'
import {
    attemptFix,
    planFix,
    processIntent,
    processQueue,
} from '../src/fix/index.ts'
import { type GhWorld, ghCtx } from './gh-kit.ts'
import { type Turn, scriptedEngine } from './scripted-engine.ts'
import { STUB_STATUS } from './stub-engine.ts'
import {
    type GhCall,
    type World,
    eventActions,
    fail,
    makeWorld,
    ok,
    proofNames,
} from './fixkit.ts'

let world: World | undefined
afterEach(() => {
    world?.cleanup()
    world = undefined
})

const VERIFY = '[verify]\ncommand = "sh test.sh"\n'
const lock = (versions: Record<string, string>): string =>
    JSON.stringify({
        packages: {
            '': {},
            ...Object.fromEntries(
                Object.entries(versions).map(([name, version]) => [
                    `node_modules/${name}`,
                    { version },
                ]),
            ),
        },
    })

type Pr = { n: number; ageDays: number; after: Record<string, string> }

type Hub = {
    state: GhWorld
    merged: string[]
    closed: { url: string; comment: string }[]
    mergeError: string | null
}

function bot(): Detector {
    return {
        ...ciBotPr,
        run: (app, ctx) =>
            ciBotPr.run(app, {
                ...ctx,
                exec: (cmd, args, opts) =>
                    cmd === 'git' && args[0] === 'remote' ?
                        Promise.resolve(ok('git@github.com:TEST/app.git\n'))
                    :   ctx.exec(cmd, args, opts),
            }),
    }
}

async function setup(
    prs: Pr[],
    config = VERIFY,
): Promise<{ w: World; hub: Hub; ids: Record<number, string> }> {
    const w = await makeWorld({ detectors: [bot()], config, remote: true })
    world = w
    const day = 86_400_000
    const hub: Hub = {
        state: {
            repo: 'TEST/app',
            pulls: prs.map((pr) => ({
                number: pr.n,
                title: `Bump shop in #${pr.n}`,
                user: { login: 'dependabot[bot]', type: 'Bot' },
                draft: false,
                created_at: new Date(
                    w.clock.at.getTime() - pr.ageDays * day,
                ).toISOString(),
                updated_at: new Date(
                    w.clock.at.getTime() - pr.ageDays * day,
                ).toISOString(),
                html_url: `https://github.com/TEST/app/pull/${pr.n}`,
                head: { sha: `h${pr.n}`, ref: `bot/bump-${pr.n}` },
            })),
            checks: Object.fromEntries(
                prs.map((pr) => [
                    `h${pr.n}`,
                    [
                        {
                            name: 'check',
                            status: 'completed',
                            conclusion: 'success',
                        },
                    ],
                ]),
            ),
            pullFiles: Object.fromEntries(
                prs.map((pr) => [
                    pr.n,
                    [{ filename: 'package-lock.json', status: 'modified' }],
                ]),
            ),
            pullCommits: Object.fromEntries(
                prs.map((pr) => [
                    pr.n,
                    [{ author: { login: 'dependabot[bot]' } }],
                ]),
            ),
            contents: {
                'main:package-lock.json': lock({ shop: '1.0.0' }),
                'basesha:package-lock.json': lock({ shop: '1.0.0' }),
                ...Object.fromEntries(
                    prs.map((pr) => [
                        `h${pr.n}:package-lock.json`,
                        lock(pr.after),
                    ]),
                ),
            },
        },
        merged: [],
        closed: [],
        mergeError: null,
    }
    w.gh.handler = (call: GhCall) => {
        const [a, b] = call.args
        if (a === 'pr' && b === 'merge') {
            if (hub.mergeError) return fail(hub.mergeError)
            hub.merged.push(call.args.join(' '))
            return ok('')
        }
        if (a === 'pr' && b === 'view')
            return ok(
                JSON.stringify({
                    mergeCommit: { oid: 'merge1' },
                    state: 'MERGED',
                }),
            )
        if (a === 'pr' && b === 'close') {
            hub.closed.push({
                url: call.args[2] as string,
                comment: call.args[
                    call.args.indexOf('--comment') + 1
                ] as string,
            })
            return ok('')
        }
        return ghCtx(w.clock.at.toISOString(), hub.state).exec('gh', call.args)
    }
    await w.scanAll()
    const ids: Record<number, string> = {}
    for (const row of w.db
        .query<{ id: string; subject: string }, []>(
            "SELECT id, subject FROM findings WHERE detector = 'ci/bot-pr'",
        )
        .all())
        ids[Number(row.subject.slice(1))] = row.id
    return { w, hub, ids }
}

const PATCH: Pr = { n: 1, ageDays: 3, after: { shop: '1.0.1' } }

test('in auto mode a safe robot pull request is merged alone, bound to the judged commit, and watched', async () => {
    const { w, hub, ids } = await setup([PATCH])
    const id = ids[1] as string
    expect(getFinding(w.db, id)).toMatchObject({
        fix: 'merge-pr',
        state: 'open',
    })
    const result = await attemptFix(w.env, id)
    expect(result.status).toBe('merged')
    expect(hub.merged).toEqual([
        'pr merge https://github.com/TEST/app/pull/1 --squash --delete-branch --match-head-commit h1',
    ])
    const finding = getFinding(w.db, id)
    expect(finding).toMatchObject({
        state: 'merged',
        mergedAlone: true,
        mergedSha: 'merge1',
        watch: 'open',
    })
    expect(eventActions(w.db, id)).toContain('merged_alone')
    const reasons = w.db
        .query<{ detail: string }, [string]>(
            "SELECT detail FROM events WHERE finding_id = ? AND action = 'merged_alone'",
        )
        .all(id)
    expect(reasons[0]?.detail).toContain(
        'merged pull request #1 by dependabot (patch update of 1 package)',
    )
    const names = proofNames(w.db, id).map((p) => p.name)
    expect(names).toContain('every check is green')
    expect(proofNames(w.db, id).every((p) => p.ok)).toBe(true)
    expect(listAttempts(w.db, id)[0]?.headSha).toBe('h1')
})

test('a robot pull request that moves what takes payments waits for a yes', async () => {
    const { w, hub, ids } = await setup([
        { ...PATCH, after: { shop: '1.0.1', stripe: '1.0.1' } },
    ])
    expect((await attemptFix(w.env, ids[1] as string)).status).toBe('proposed')
    expect(hub.merged).toEqual([])
    expect(getChange(w.db, ids[1] as string).failure).toContain('payments')
})

test('a robot pull request that moves what a rule keeps is not merged, nor taken again', async () => {
    const { w, hub, ids } = await setup([PATCH])
    const id = ids[1] as string
    setRules(w.db, w.ctx, w.app, ['Never touch shop.'])
    await attemptFix(w.env, id)
    expect(hub.merged).toEqual([])
    expect(getFinding(w.db, id)?.state).toBe('open')
    expect((await attemptFix(w.env, id)).status).toBe('skipped')
    expect(hub.merged).toEqual([])
})

test('a robot pull request is read against a rule in loose words, and waits when it cannot be', async () => {
    const { w, hub, ids } = await setup([PATCH])
    const id = ids[1] as string
    setRules(w.db, w.ctx, w.app, ['Leave the shop library alone'])
    const engine = scriptedEngine((() => ({
        broken: [{ rule: 1, moved: 1, how: 'It moves shop.' }],
    })) as unknown as Turn)
    engine.status = async () => ({ ...STUB_STATUS, signedIn: false })
    w.env.engine = engine
    expect((await attemptFix(w.env, id)).status).toBe('skipped')
    w.env.engine = { ...engine, status: async () => STUB_STATUS }
    w.clock.at = new Date(w.clock.at.getTime() + 10 * 60_000)
    await attemptFix(w.env, id)
    expect(engine.runs[0]?.prompt).toContain('1. shop from 1.0.0 to 1.0.1')
    expect(hub.merged).toEqual([])
    expect((await attemptFix(w.env, id)).status).toBe('skipped')
    expect(engine.runs).toHaveLength(1)
})

test('a robot pull request once refused for a rule waits for a yes when its next version is let through', async () => {
    const { w, hub, ids } = await setup([PATCH])
    const id = ids[1] as string
    setRules(w.db, w.ctx, w.app, ['Leave the shop library alone'])
    const answers = [
        { broken: [{ rule: 1, moved: 1, how: 'It moves shop.' }] },
        { broken: [] },
    ]
    w.env.engine = scriptedEngine((() => answers.shift()) as unknown as Turn)
    await attemptFix(w.env, id)
    expect(hub.merged).toEqual([])

    hub.state.pulls = hub.state.pulls?.map((pull) => ({
        ...(pull as object),
        head: { sha: 'h1b', ref: 'bot/bump-1' },
    }))
    hub.state.checks = { ...hub.state.checks, h1b: hub.state.checks?.h1 ?? [] }
    hub.state.contents = {
        ...hub.state.contents,
        'h1b:package-lock.json': lock({ shop: '1.0.2' }),
    }
    w.clock.at = new Date(w.clock.at.getTime() + 60 * 60_000)
    await w.scanAll()
    expect((await attemptFix(w.env, id)).status).toBe('proposed')
    expect(answers).toEqual([])
    expect(hub.merged).toEqual([])
    expect(getChange(w.db, id).failure).toContain(
        'went against your rule "Leave the shop library alone"',
    )
})

test('in propose mode the pull request stays proposed, and approve merges the judged commit', async () => {
    const { w, hub, ids } = await setup(
        [PATCH],
        `${VERIFY}[policy]\nmode = "propose"\n`,
    )
    const id = ids[1] as string
    const result = await attemptFix(w.env, id)
    expect(result.status).toBe('proposed')
    expect(hub.merged).toEqual([])
    expect(getFinding(w.db, id)).toMatchObject({
        state: 'proposed',
        prUrl: 'https://github.com/TEST/app/pull/1',
    })
    setIntent(w.db, id, 'approve', { actor: 'user', now: w.ctx.now() })
    expect((await processIntent(w.env, id)).status).toBe('done')
    expect(hub.merged).toHaveLength(1)
    expect(hub.merged[0]).toContain('--match-head-commit h1')
    expect(getFinding(w.db, id)).toMatchObject({
        state: 'merged',
        mergedAlone: false,
        watch: 'none',
    })
})

test('the botPrs switch lowers an auto app to propose or report, never higher', async () => {
    const { w, hub, ids } = await setup(
        [PATCH],
        `[policy]\nbotPrs = "propose"\n${VERIFY}`,
    )
    expect((await attemptFix(w.env, ids[1] as string)).status).toBe('proposed')
    expect(hub.merged).toEqual([])
    w.cleanup()
    world = undefined
    const held = await setup([PATCH], `[policy]\nbotPrs = "report"\n${VERIFY}`)
    const result = await attemptFix(held.w.env, held.ids[1] as string)
    expect(result.status).not.toBe('merged')
    expect(held.hub.merged).toEqual([])
})

test('approve is refused when the pull request moved after it was judged', async () => {
    const { w, hub, ids } = await setup(
        [PATCH],
        `${VERIFY}[policy]\nmode = "propose"\n`,
    )
    const id = ids[1] as string
    await attemptFix(w.env, id)
    ;(hub.state.pulls as { head: { sha: string } }[])[0]!.head.sha = 'h1-moved'
    hub.state.checks!['h1-moved'] = [
        { name: 'check', status: 'completed', conclusion: 'success' },
    ]
    hub.state.contents!['h1-moved:package-lock.json'] = lock({ shop: '1.0.1' })
    setIntent(w.db, id, 'approve', { actor: 'user', now: w.ctx.now() })
    const result = await processIntent(w.env, id)
    expect(result.status).toBe('skipped')
    expect(hub.merged).toEqual([])
    expect(getFinding(w.db, id)?.state).toBe('open')
    expect(eventActions(w.db, id)).toContain('approve_blocked')
})

test('a robot pull request that moved since the yes comes back with why, apart from the yes to all', async () => {
    const { w, hub, ids } = await setup(
        [PATCH],
        `${VERIFY}[policy]\nmode = "propose"\n`,
    )
    const id = ids[1] as string
    const page = { ...w.env, version: '1' } as unknown as QueryEnv
    await attemptFix(w.env, id)
    const { state } = hub
    ;(state.pulls as { head: { sha: string } }[])[0]!.head.sha = 'h1b'
    state.checks!.h1b = state.checks!.h1!
    state.contents!['h1b:package-lock.json'] = lock({
        shop: '1.0.1',
        surprise: '9.0.0',
    })
    setIntent(w.db, id, 'approve', { actor: 'user', now: w.clock.at })
    await processIntent(w.env, id)
    await attemptFix(w.env, id, { force: true })
    expect((await homeOf(page)).needsYou).toMatchObject([
        {
            type: 'ready',
            madeAnew: true,
            why: expect.stringContaining(REDO.bot),
        },
    ])
    expect(actTogether(page, { ids: [id] })).toMatchObject({ done: 0 })
    expect(hub.merged).toEqual([])
})

test('a check that turns red between detection and the fix stops the merge', async () => {
    const { w, hub, ids } = await setup([PATCH])
    hub.state.checks!['h1'] = [
        { name: 'check', status: 'completed', conclusion: 'failure' },
    ]
    const result = await attemptFix(w.env, ids[1] as string)
    expect(result.status).toBe('failed_gate')
    expect(result.reason).toContain('every check is green')
    expect(hub.merged).toEqual([])
    expect(getFinding(w.db, ids[1] as string)?.state).toBe('open')
})

test('a merge GitHub refuses leaves the pull request proposed with the reason', async () => {
    const { w, hub, ids } = await setup([PATCH])
    hub.mergeError = 'Head branch was modified. Review and try the merge again.'
    const result = await attemptFix(w.env, ids[1] as string)
    expect(result.status).toBe('proposed')
    expect(result.reason).toContain(
        'the merge failed: Head branch was modified',
    )
    expect(getFinding(w.db, ids[1] as string)?.state).toBe('proposed')
})

test('a superseded robot pull request is closed with a comment naming its replacement', async () => {
    const { w, hub, ids } = await setup([
        { n: 1, ageDays: 5, after: { shop: '1.0.1' } },
        { n: 2, ageDays: 2, after: { shop: '1.0.2' } },
    ])
    const id = ids[1] as string
    expect(getFinding(w.db, id)?.evidence).toMatchObject({ action: 'close' })
    const result = await attemptFix(w.env, id)
    expect(result.status).toBe('merged')
    expect(hub.closed).toHaveLength(1)
    expect(hub.closed[0]?.url).toBe('https://github.com/TEST/app/pull/1')
    expect(hub.closed[0]?.comment).toBe(
        'Closed by maintain: #2 replaces this pull request, it updates the same packages.',
    )
    expect(hub.merged).toEqual([])
    expect(getFinding(w.db, id)).toMatchObject({
        state: 'resolved',
        mergedAlone: true,
        watch: 'none',
    })
    const detail = w.db
        .query<{ detail: string }, [string]>(
            "SELECT detail FROM events WHERE finding_id = ? AND action = 'closed_alone'",
        )
        .get(id)?.detail
    expect(detail).toContain(
        'closed pull request #1 by dependabot (replaced by #2)',
    )
})

test('in propose mode a dead pull request waits for approval and approve closes it', async () => {
    const { w, hub, ids } = await setup(
        [
            { n: 1, ageDays: 5, after: { shop: '1.0.1' } },
            { n: 2, ageDays: 2, after: { shop: '1.0.2' } },
        ],
        `${VERIFY}[policy]\nmode = "propose"\n`,
    )
    const id = ids[1] as string
    expect((await attemptFix(w.env, id)).status).toBe('proposed')
    expect(hub.closed).toEqual([])
    setIntent(w.db, id, 'approve', { actor: 'user', now: w.ctx.now() })
    await processIntent(w.env, id)
    expect(hub.closed).toHaveLength(1)
    expect(getFinding(w.db, id)?.state).toBe('resolved')
    const told = runEventsAfter(w.db, 0, id).map((event) => event.sentence)
    expect(told).toContain('Clearing it away')
    expect(told).not.toContain('Sending it online')
})

test('reject keeps the robot pull request open and holds the finding', async () => {
    const { w, hub, ids } = await setup(
        [PATCH],
        `${VERIFY}[policy]\nmode = "propose"\n`,
    )
    const id = ids[1] as string
    await attemptFix(w.env, id)
    setIntent(w.db, id, 'reject', {
        actor: 'user',
        now: w.ctx.now(),
        reason: 'not this week',
    })
    expect((await processIntent(w.env, id)).status).toBe('done')
    expect(hub.closed).toEqual([])
    expect(hub.merged).toEqual([])
    expect(getFinding(w.db, id)).toMatchObject({ state: 'open', hold: true })
})

test('the queue closes a superseded pull request before it merges the one that replaces it', async () => {
    const { w, hub, ids } = await setup([
        { n: 1, ageDays: 5, after: { shop: '1.0.1' } },
        { n: 2, ageDays: 2, after: { shop: '1.0.2' } },
    ])
    const queue = await processQueue(w.ctx, w.env)
    expect(queue.attempts.map((a) => a.status)).toEqual(['merged', 'merged'])
    expect(hub.closed.map((c) => c.url)).toEqual([
        'https://github.com/TEST/app/pull/1',
    ])
    expect(hub.merged).toHaveLength(1)
    expect(getFinding(w.db, ids[1] as string)?.state).toBe('resolved')
    expect(getFinding(w.db, ids[2] as string)?.state).toBe('merged')
})

test('show lists every gate in plain words and the packages stay readable', async () => {
    const { w, ids } = await setup([PATCH])
    const lines = evidenceLines(
        'ci/bot-pr',
        getFinding(w.db, ids[1] as string)?.evidence ?? null,
    ).join('\n')
    expect(lines).toContain(
        'passed: every check is green, every check on the head commit passed',
    )
    expect(lines).toContain(
        'Updates: name shop, from 1.0.0, to 1.0.1, class patch',
    )
})

test('the plan for a robot pull request says merge or close, with no agent step', async () => {
    const { w, ids } = await setup([PATCH])
    const auto = await planFix(w.env, ids[1] as string, true)
    expect(auto.outcome).toBe('squash-merged alone once every gate still holds')
    expect(auto.steps.join(' ')).not.toContain('agent')
    expect(auto.steps.join(' ')).not.toContain('clone')
    w.cleanup()

    const proposed = await setup(
        [PATCH],
        `${VERIFY}[policy]\nmode = "propose"\n`,
    )
    const plan = await planFix(proposed.w.env, proposed.ids[1] as string, true)
    expect(plan.outcome).toBe('proposed only: the policy mode is propose')
})

test('checks that are still running park the attempt without counting it, and the queue goes on', async () => {
    const { w, hub, ids } = await setup([
        PATCH,
        { n: 2, ageDays: 3, after: { shop: '1.0.1' } },
    ])
    hub.state.checks = {
        ...hub.state.checks,
        h1: [{ name: 'check', status: 'in_progress', conclusion: null }],
    }
    const parked = await attemptFix(w.env, ids[1] as string)
    expect(parked.status).toBe('parked')
    expect(getFinding(w.db, ids[1] as string)).toMatchObject({
        state: 'open',
        attempts: 0,
    })
    const result = await processQueue(w.ctx, w.env)
    expect(result.attempts.map((a) => a.status)).toContain('merged')
    expect(hub.merged.some((m) => m.includes('/pull/2'))).toBe(true)
})

test('a pull request with a full page of files is never judged only dependency files', async () => {
    const { w, hub, ids } = await setup([PATCH])
    hub.state.pullFiles = {
        1: Array.from({ length: 100 }, () => ({
            filename: 'package-lock.json',
            status: 'modified',
        })),
    }
    const result = await attemptFix(w.env, ids[1] as string)
    expect(result.status).toBe('failed_gate')
    expect(result.reason).toContain('only dependency files change')
    expect(hub.merged).toEqual([])
})

const GITHUB_ANSWERS = join(import.meta.dirname, 'fixtures/gh/dependabot.json')

test('real Dependabot updates are each their own offer, never one yes for two', async () => {
    const w = await makeWorld({
        detectors: [bot()],
        config: `${VERIFY}[policy]\nmode = "propose"\n`,
        remote: true,
    })
    world = w
    w.clock.at = new Date('2026-12-30T20:00:00Z')
    const github: GhWorld = {
        ...(JSON.parse(readFileSync(GITHUB_ANSWERS, 'utf8')) as GhWorld),
        repo: 'TEST/app',
    }
    w.gh.handler = (call: GhCall) =>
        ghCtx(w.clock.at.toISOString(), github).exec('gh', call.args)
    await w.scanAll()
    for (const { id } of w.db
        .query<{ id: string }, []>(
            "SELECT id FROM findings WHERE detector = 'ci/bot-pr'",
        )
        .all())
        if (getFinding(w.db, id)?.fix === 'merge-pr')
            await attemptFix(w.env, id)
    const page = { ...w.env, version: '1' } as unknown as QueryEnv
    const offers = (await homeOf(page)).needsYou
    expect(offers.map((n) => [n.what, n.same.length]).toSorted()).toEqual([
        ['Bring in the ready update of ms', 0],
        ['Bring in the ready update of picocolors', 0],
        ['Move nanoid to its new version 6.0.2', 0],
    ])
})

const MAJOR: Pr = { n: 1, ageDays: 3, after: { shop: '2.0.0' } }

test('a major robot update waits on the home page and goes online on a yes', async () => {
    const { w, hub, ids } = await setup([MAJOR])
    const id = ids[1] as string
    expect((await attemptFix(w.env, id)).status).toBe('proposed')
    expect(hub.merged).toEqual([])
    const home = await homeOf({ ...w.env } as unknown as QueryEnv)
    expect(home.needsYou).toMatchObject([
        {
            type: 'ready',
            changeId: id,
            what: 'Move shop to its new version 2.0.0',
        },
    ])
    setIntent(w.db, id, 'approve', { actor: 'user', now: w.clock.at })
    await processIntent(w.env, id)
    expect(hub.merged).toHaveLength(1)
    expect(getFinding(w.db, id)?.state).toBe('merged')
})

test('a yes on an update the robot has withdrawn leaves nothing to clear away', async () => {
    const { w, hub, ids } = await setup([MAJOR])
    const id = ids[1] as string
    await attemptFix(w.env, id)
    hub.state.pulls = []
    const handler = w.gh.handler!
    w.gh.handler = (call: GhCall) =>
        call.args[0] === 'pr' && call.args[1] === 'view' ?
            ok(JSON.stringify({ mergeCommit: null, state: 'CLOSED' }))
        :   handler(call)
    setIntent(w.db, id, 'approve', { actor: 'user', now: w.clock.at })
    await processIntent(w.env, id)
    expect(hub.merged).toEqual([])
    expect(getFinding(w.db, id)).toMatchObject({
        state: 'dismissed',
        // Not for good: the robot may open it again.
        dismissUntil: expect.any(String),
    })
    expect(getChange(w.db, id)).toMatchObject({
        failure: null,
        why: 'The robot that proposed it took it back, so there is nothing to do.',
    })
})

test('a robot pull request that touches payments waits, by the lines of its files', async () => {
    const { w, hub, ids } = await setup([PATCH])
    const id = ids[1] as string
    hub.state.pullFiles = {
        1: [
            { filename: 'package-lock.json', status: 'modified' },
            {
                filename: 'package.json',
                status: 'modified',
                patch: '@@ -1,3 +1,3 @@\n-"monthlyPrice": 9\n+"monthlyPrice": 12',
            },
        ],
    }
    hub.state.contents = {
        ...hub.state.contents,
        'main:package.json': '{"dependencies":{"shop":"1.0.0"}}',
        'basesha:package.json': '{"dependencies":{"shop":"1.0.0"}}',
        'h1:package.json': '{"dependencies":{"shop":"1.0.1"}}',
    }
    const done = await attemptFix(w.env, id)
    expect(done).toMatchObject({ status: 'proposed' })
    expect(getChange(w.db, id).failure).toContain('it touches payments')
    expect(hub.merged).toEqual([])
})

test.each([
    [{ money: 'yes', people: 'no' }, 'proposed'],
    [undefined, 'proposed'],
    [{ money: 'no', people: 'no' }, 'merged'],
])('a robot pull request read as %p ends %s', async (touches, expected) => {
    const { w, hub, ids } = await setup([PATCH])
    const id = ids[1] as string
    setRules(w.db, w.ctx, w.app, ['Keep the pages in blue'])
    const engine = scriptedEngine((() => ({
        broken: [],
        touches,
    })) as unknown as Turn)
    w.env.engine = engine
    expect((await attemptFix(w.env, id)).status).toBe(expected as 'proposed')
    expect(hub.merged).toHaveLength(expected === 'merged' ? 1 : 0)
    expect(engine.runs).toHaveLength(1)
})
