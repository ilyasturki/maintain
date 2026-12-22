import { afterEach, expect, test } from 'bun:test'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { listAttempts } from '../src/core/attempts.ts'
import { isPlain } from '../src/api/sentences.ts'
import { changeState, getChange, patchChange } from '../src/core/changes.ts'
import { getFinding, setIntent } from '../src/core/finding.ts'
import { setGlobalPause } from '../src/core/meta.ts'
import type { Detector } from '../src/core/detector.ts'
import type { Recipe } from '../src/core/recipe.ts'
import {
    attemptFix,
    planFix,
    processIntent,
    processQueue,
} from '../src/fix/index.ts'
import {
    type World,
    VERSION_RECIPE,
    branches,
    eventActions,
    fakeGithub,
    fakeSecret,
    makeWorld,
    noLicense,
    proofNames,
    snapshot,
    staleVersion,
} from './fixkit.ts'

let world: World | null = null
afterEach(() => {
    world?.cleanup()
    world = null
})

const VERIFY = '[verify]\ncommand = "sh test.sh"\n'
const FIX = 'cp latest.txt VERSION'
const recipe = (extra: string, paths: string[] = ['VERSION']): Recipe => ({
    commands: [['sh', '-c', `${FIX} && ${extra}`]],
    allowedPaths: paths,
})

async function setup(
    options: Parameters<typeof makeWorld>[0] = {},
): Promise<World> {
    world = await makeWorld(options)
    await world.scanAll()
    return world
}

function gateTable(): [string, Recipe, string][] {
    return [
        [
            'an edit outside the allowed paths',
            recipe('echo x > extra.txt'),
            'gate:paths',
        ],
        [
            'a deleted test',
            recipe('find tests/a.test.js -delete', ['VERSION', 'tests/**']),
            'gate:tests-kept',
        ],
        [
            'a newly skipped test',
            recipe('echo "test.skip(\'b\', () => {})" >> tests/a.test.js', [
                'VERSION',
                'tests/**',
            ]),
            'gate:tests-kept',
        ],
        [
            'fewer tests passing',
            recipe('echo 1 > tests/passing.txt', ['VERSION', 'tests/**']),
            'gate:proof',
        ],
        [
            'the detector still firing',
            {
                commands: [['sh', '-c', 'echo x > notes.txt']],
                allowedPaths: ['notes.txt'],
            },
            'gate:detector-clean',
        ],
        [
            'a new finding',
            recipe('find LICENSE -delete', ['VERSION', 'LICENSE']),
            'gate:no-new-findings',
        ],
        [
            'a secret in the diff',
            recipe(`echo ${fakeSecret()} > config.txt`, [
                'VERSION',
                'config.txt',
            ]),
            'gate:no-secret',
        ],
    ]
}

for (const [name, bad, gate] of gateTable()) {
    test(`a fix with ${name} is refused by ${gate} and leaves nothing behind`, async () => {
        const w = await setup({ detectors: [staleVersion(bad), noLicense] })
        const before = snapshot(w.repo.path)
        const bareBefore = w.repo.git('ls-remote', w.repo.remotePath as string)
        const id = w.findingId()
        const result = await attemptFix(w.env, id)
        expect(result.status).toBe('failed_gate')
        const red = proofNames(w.db, id).filter(
            (p) => !p.ok && p.name.startsWith('gate:'),
        )
        expect(red.map((p) => p.name)).toContain(gate)
        expect(getFinding(w.db, id)?.state).toBe('open')
        expect(getFinding(w.db, id)?.attempts).toBe(1)
        expect(listAttempts(w.db, id)[0]?.outcome).toBe('failed_gate')
        expect(branches(join(w.home.path, 'state/work', w.app.id))).toEqual([])
        expect(snapshot(w.repo.path)).toBe(before)
        expect(w.repo.git('ls-remote', w.repo.remotePath as string)).toBe(
            bareBefore,
        )
        expect(w.repo.git('show', 'main:VERSION')).toBe('1.0.0')
    })
}

test('a recipe fix on a side app is merged alone by fast-forward in a clean checkout', async () => {
    const w = await setup()
    const id = w.findingId()
    const result = await attemptFix(w.env, id)
    expect(result.status).toBe('merged')
    const finding = getFinding(w.db, id)
    expect(finding?.state).toBe('merged')
    expect(finding?.mergedAlone).toBe(true)
    expect(finding?.watch).toBe('none')
    expect(w.repo.git('show', 'main:VERSION')).toBe('1.0.1')
    expect(w.repo.git('status', '--porcelain')).toBe('')
    expect(branches(w.repo.path)).toEqual([])
    const names = proofNames(w.db, id).map((p) => p.name)
    expect(names).toEqual([
        'baseline',
        'apply',
        'gate:paths',
        'gate:tests-kept',
        'gate:no-secret',
        'gate:proof',
        'gate:detector-clean',
        'gate:no-new-findings',
    ])
    const events = eventActions(w.db, id)
    expect(events).toContain('fix_started')
    expect(events).toContain('merged_alone')
})

test('a proposed fix waits, and approve merges it through the same checks', async () => {
    const w = await setup({ config: `${VERIFY}[policy]\nmode = "propose"\n` })
    const id = w.findingId()
    const result = await attemptFix(w.env, id)
    expect(result.status).toBe('proposed')
    expect(getFinding(w.db, id)?.state).toBe('proposed')
    expect(w.repo.git('show', 'main:VERSION')).toBe('1.0.0')
    const branch = getFinding(w.db, id)?.branch as string
    expect(branches(w.repo.path)).toEqual([branch])
    patchChange(w.db, id, { failure: 'It could not go online.' })
    setIntent(w.db, id, 'approve', { actor: 'user', now: w.ctx.now() })
    const approved = await processIntent(w.env, id)
    expect(approved.status).toBe('done')
    expect(getChange(w.db, id).failure).toBeNull()
    expect(getFinding(w.db, id)?.state).toBe('merged')
    expect(getFinding(w.db, id)?.mergedAlone).toBe(false)
    expect(w.repo.git('show', 'main:VERSION')).toBe('1.0.1')
    expect(branches(w.repo.path)).toEqual([])
})

test('a prod app defaults to auto, and an explicit propose keeps it proposed', async () => {
    const auto = await setup({ config: `tier = "prod"\n${VERIFY}` })
    expect((await attemptFix(auto.env, auto.findingId())).status).toBe('merged')
    auto.cleanup()
    const held = await setup({
        config: `tier = "prod"\n${VERIFY}[policy]\nmode = "propose"\n`,
    })
    expect((await attemptFix(held.env, held.findingId())).status).toBe(
        'proposed',
    )
})

test('an app with no chosen mode is never fixed, and the queue says so once', async () => {
    const w = await setup({ config: VERIFY, mode: null })
    const result = await attemptFix(w.env, w.findingId())
    expect(result.status).toBe('skipped')
    expect(result.reason).toContain('no mode chosen')
    const queue = await processQueue(w.env.ctx, w.env)
    expect(queue.attempts).toEqual([])
    expect(queue.unchosen).toEqual([w.app.id])
    expect(listAttempts(w.db, w.findingId())).toEqual([])
})

test('an app with no proof command gets a proposal, never a merge', async () => {
    const w = await setup({ config: '' })
    const id = w.findingId()
    const result = await attemptFix(w.env, id)
    expect(result.status).toBe('proposed')
    expect(result.reason).toContain('the proof is none')
    expect(w.repo.git('show', 'main:VERSION')).toBe('1.0.0')
})

test('a kind outside autoMerge is proposed even with a strong proof', async () => {
    const w = await setup({
        detectors: [
            staleVersion(VERSION_RECIPE, 'deterministic', 'major'),
            noLicense,
        ],
        globalConfig: '[policy]\nautoMerge = ["deps/outdated:patch"]\n',
    })
    const result = await attemptFix(w.env, w.findingId())
    expect(result.status).toBe('proposed')
    expect(result.reason).toContain('autoMerge')
})

test('a red baseline stops the attempt and asks the owner', async () => {
    const w = await setup({
        files: { 'tests/passing.txt': '3\n', 'test.sh': 'exit 1\n' },
    })
    const id = w.findingId()
    const result = await attemptFix(w.env, id)
    expect(result.status).toBe('needs_you')
    expect(getFinding(w.db, id)?.state).toBe('needs_you')
    expect(result.reason).toContain('already failing')
    expect(branches(join(w.home.path, 'state/work', w.app.id))).toEqual([])
})

test('a pause set mid-run stops the attempt before it publishes', async () => {
    const w = await setup()
    const id = w.findingId()
    w.hooks.afterExec = (cmd, args) => {
        if (cmd === 'sh' && args.join(' ').includes('test.sh'))
            setGlobalPause(w.db, true, w.ctx.now())
    }
    const result = await attemptFix(w.env, id)
    expect(result.status).toBe('parked')
    expect(getFinding(w.db, id)?.state).toBe('open')
    expect(getFinding(w.db, id)?.attempts).toBe(0)
    expect(w.repo.git('show', 'main:VERSION')).toBe('1.0.0')
})

test('a paused app and a global pause both refuse an attempt', async () => {
    const w = await setup()
    const id = w.findingId()
    w.db.query('UPDATE apps SET paused = 1').run()
    expect((await attemptFix(w.env, id)).reason).toBe('the app is paused')
    w.db.query('UPDATE apps SET paused = 0').run()
    setGlobalPause(w.db, true, w.ctx.now())
    expect((await attemptFix(w.env, id)).reason).toBe('everything is paused')
    expect((await processQueue(w.ctx, w.env)).attempts).toEqual([])
})

test('a lock held by a live process blocks, a stale one is taken over', async () => {
    const w = await setup()
    const id = w.findingId()
    const lock = join(w.home.path, 'state/work', `${w.app.id}.lock`)
    mkdirSync(join(w.home.path, 'state/work'), { recursive: true })
    writeFileSync(
        lock,
        JSON.stringify({ pid: process.pid, startedAt: 'x', procStart: null }),
    )
    expect((await attemptFix(w.env, id)).reason).toContain('another attempt')
    writeFileSync(
        lock,
        JSON.stringify({
            pid: 2 ** 22 + 12345,
            startedAt: 'x',
            procStart: null,
        }),
    )
    expect((await attemptFix(w.env, id)).status).toBe('merged')
    expect(existsSync(lock)).toBe(false)
})

test('reject closes the proposal, remembers why and stops retries until a fix intent', async () => {
    const w = await setup({ config: `${VERIFY}[policy]\nmode = "propose"\n` })
    const id = w.findingId()
    await attemptFix(w.env, id)
    setIntent(w.db, id, 'reject', {
        actor: 'user',
        now: w.ctx.now(),
        reason: 'too risky this week',
    })
    expect((await processIntent(w.env, id)).status).toBe('done')
    const finding = getFinding(w.db, id)
    expect(finding?.state).toBe('open')
    expect(finding?.hold).toBe(true)
    expect(branches(w.repo.path)).toEqual([])
    const reasons = w.db
        .query<{ detail: string }, [string]>(
            "SELECT detail FROM events WHERE finding_id = ? AND action = 'reject'",
        )
        .all(id)
    expect(reasons[0]?.detail).toContain('too risky this week')
    w.clock.at = new Date(w.clock.at.getTime() + 24 * 3_600_000)
    const queue = await processQueue(w.ctx, w.env)
    expect(queue.attempts).toEqual([])
    setIntent(w.db, id, 'fix', { actor: 'user', now: w.ctx.now() })
    expect((await processIntent(w.env, id)).status).toBe('done')
    expect(getFinding(w.db, id)?.state).toBe('proposed')
})

test('undo reverts a merged fix, remembers why and holds the finding', async () => {
    const w = await setup()
    const id = w.findingId()
    await attemptFix(w.env, id)
    setIntent(w.db, id, 'undo', {
        actor: 'user',
        now: w.ctx.now(),
        reason: 'broke staging',
    })
    expect((await processIntent(w.env, id)).status).toBe('done')
    const finding = getFinding(w.db, id)
    expect(finding?.state).toBe('open')
    expect(finding?.hold).toBe(true)
    expect(w.repo.git('show', 'main:VERSION')).toBe('1.0.0')
    expect(w.repo.git('status', '--porcelain')).toBe('')
    expect(eventActions(w.db, id)).toContain('reverted')
})

test('a checked-out default branch is never moved alone: the fix waits with the command to run', async () => {
    const w = await setup({ ownerCheckedOut: true })
    const id = w.findingId()
    const result = await attemptFix(w.env, id)
    expect(result.status).toBe('proposed')
    const branch = getFinding(w.db, id)?.branch as string
    expect(result.reason).toContain(
        `git -C ${w.repo.path} merge --ff-only ${branch}`,
    )
    expect(w.repo.git('show', 'HEAD:VERSION')).toBe('1.0.0')
    expect(w.repo.git('status', '--porcelain')).toBe('')
    setIntent(w.db, id, 'approve', { actor: 'user', now: w.ctx.now() })
    expect((await processIntent(w.env, id)).status).toBe('done')
    expect(w.repo.git('show', 'HEAD:VERSION')).toBe('1.0.1')
    expect(getFinding(w.db, id)?.mergedAlone).toBe(false)
})

test('approve on a dirty owner checkout refuses and names the command to run', async () => {
    const w = await setup({ ownerCheckedOut: true })
    const id = w.findingId()
    await attemptFix(w.env, id)
    w.repo.write('scratch.txt', 'mine\n')
    setIntent(w.db, id, 'approve', { actor: 'user', now: w.ctx.now() })
    const approved = await processIntent(w.env, id)
    expect(approved.status).toBe('needs_you')
    expect(approved.reason).toContain('git -C')
    expect(w.repo.git('status', '--porcelain')).toBe('?? scratch.txt')
    expect(w.repo.git('show', 'HEAD:VERSION')).toBe('1.0.0')
})

test('a default branch that is not checked out is moved by a push', async () => {
    const w = await setup()
    const result = await attemptFix(w.env, w.findingId())
    expect(result.status).toBe('merged')
    expect(w.repo.git('show', 'main:VERSION')).toBe('1.0.1')
    expect(w.repo.git('rev-parse', '--abbrev-ref', 'HEAD')).toBe('wip')
})

test('the attempt cap, the backoff and the fix intent', async () => {
    const bad = recipe('echo x > extra.txt')
    const w = await setup({
        detectors: [staleVersion(bad), noLicense],
        config: `${VERIFY}[policy]\nmaxAttempts = 2\n`,
    })
    const id = w.findingId()
    expect((await attemptFix(w.env, id)).status).toBe('failed_gate')
    expect((await attemptFix(w.env, id)).reason).toContain('minutes ago')
    w.clock.at = new Date(w.clock.at.getTime() + 2 * 3_600_000)
    expect((await attemptFix(w.env, id)).status).toBe('failed_gate')
    expect(getFinding(w.db, id)?.state).toBe('gave_up')
    w.clock.at = new Date(w.clock.at.getTime() + 2 * 3_600_000)
    expect((await attemptFix(w.env, id)).status).toBe('skipped')
    setIntent(w.db, id, 'fix', { actor: 'user', now: w.ctx.now() })
    const forced = await processIntent(w.env, id)
    expect(forced.status).toBe('done')
    expect(listAttempts(w.db, id)).toHaveLength(3)
})

test('the daily fix and attempt caps are checked before work starts', async () => {
    const w = await setup({ config: `${VERIFY}[policy]\nmaxFixesPerDay = 1\n` })
    const id = w.findingId()
    await attemptFix(w.env, id)
    w.db.query("UPDATE findings SET state = 'open', attempts = 0").run()
    w.clock.at = new Date(w.clock.at.getTime() + 2 * 3_600_000)
    const again = await attemptFix(w.env, id)
    expect(again.status).toBe('skipped')
    expect(again.reason).toContain('in 24 hours')
})

test('a dry run prints a plan and writes nothing', async () => {
    const w = await setup()
    const id = w.findingId()
    const before = snapshot(w.repo.path)
    const events = w.db
        .query<{ n: number }, []>('SELECT COUNT(*) AS n FROM events')
        .get()?.n
    const plan = await planFix(w.env, id, true)
    expect(plan.eligible).toBe(true)
    expect(plan.proof.strength).toBe('strong')
    expect(plan.outcome).toContain('merged alone')
    expect(snapshot(w.repo.path)).toBe(before)
    expect(
        w.db.query<{ n: number }, []>('SELECT COUNT(*) AS n FROM events').get()
            ?.n,
    ).toBe(events)
    expect(existsSync(join(w.home.path, 'state/work'))).toBe(false)
})

test('a github app gets a pull request, merges when checks are green, and is watched', async () => {
    const w = await setup({
        remote: true,
        files: { '.github/workflows/ci.yml': 'name: ci\non: push\n' },
    })
    const hub = fakeGithub(w)
    const id = w.findingId()
    const result = await attemptFix(w.env, id)
    expect(result.status).toBe('merged')
    const finding = getFinding(w.db, id)
    expect(finding?.prUrl).toBe('https://github.com/TEST/app/pull/1')
    expect(finding?.watch).toBe('open')
    expect(w.repo.git('show', 'main:VERSION')).toBe('1.0.0')
    expect(
        w.repo.git(
            '--git-dir',
            w.repo.remotePath as string,
            'show',
            'main:VERSION',
        ),
    ).toBe('1.0.1')
    expect(hub.created).toHaveLength(1)
    const create = w.gh.calls.find((c) => c.args[1] === 'create')
    const body = create?.args[create.args.indexOf('--body') + 1] as string
    expect(body).toContain('## Proofs')
    expect(body).toContain('watches the default branch CI')
    expect(body).toContain('maintain undo')
})

test('an app with a github remote but no workflow says so in the pull request', async () => {
    const w = await setup({ remote: true })
    fakeGithub(w)
    const id = w.findingId()
    expect((await attemptFix(w.env, id)).status).toBe('merged')
    expect(getFinding(w.db, id)?.watch).toBe('none')
    const create = w.gh.calls.find((c) => c.args[1] === 'create')
    expect(create?.args[create.args.indexOf('--body') + 1]).toContain('no CI')
})

test('red pull request checks leave the fix proposed', async () => {
    const w = await setup({
        remote: true,
        files: { '.github/workflows/ci.yml': 'name: ci\n' },
    })
    fakeGithub(w, {
        checks: JSON.stringify([
            { name: 'lint', bucket: 'pass' },
            { name: 'test', bucket: 'fail' },
        ]),
    })
    const id = w.findingId()
    const result = await attemptFix(w.env, id)
    expect(result.status).toBe('proposed')
    expect(result.reason).toContain('red (test)')
    expect(w.gh.calls.some((c) => c.args[1] === 'merge')).toBe(false)
})

test('a red default branch blocks a merge that is not a ci repair', async () => {
    const w = await setup({ remote: true })
    fakeGithub(w, {
        ci: JSON.stringify([
            { status: 'completed', conclusion: 'failure', workflowName: 'ci' },
        ]),
    })
    const result = await attemptFix(w.env, w.findingId())
    expect(result.status).toBe('proposed')
    expect(result.reason).toContain('default branch CI is red')
})

test('an unreadable default branch CI fails closed', async () => {
    const w = await setup({ remote: true })
    fakeGithub(w)
    const handler = w.gh.handler
    w.gh.handler = (call) =>
        call.args[0] === 'run' ?
            { code: 1, stdout: '', stderr: 'no auth', timedOut: false }
        :   handler(call)
    const result = await attemptFix(w.env, w.findingId())
    expect(result.status).toBe('proposed')
})

test('the watch reverts a merge by itself when the default branch CI turns red', async () => {
    const w = await setup({
        remote: true,
        files: { '.github/workflows/ci.yml': 'name: ci\n' },
    })
    const hub = fakeGithub(w)
    const id = w.findingId()
    await attemptFix(w.env, id)
    const mergedSha = getFinding(w.db, id)?.mergedSha as string
    fakeGithub(w, {
        ci: JSON.stringify([
            {
                headSha: mergedSha,
                status: 'completed',
                conclusion: 'failure',
                url: 'https://github.com/TEST/app/actions/runs/1',
                workflowName: 'ci',
            },
        ]),
    })
    void hub
    const queue = await processQueue(w.ctx, w.env)
    expect(queue.watched[0]?.outcome).toBe('red-reverted')
    const finding = getFinding(w.db, id)
    expect(finding?.state).toBe('needs_you')
    expect(finding?.hold).toBe(true)
    expect(
        w.repo.git(
            '--git-dir',
            w.repo.remotePath as string,
            'show',
            'main:VERSION',
        ),
    ).toBe('1.0.0')
    expect(eventActions(w.db, id)).toContain('reverted_by_watch')
    expect(changeState(w.db, finding!)).toBe('undone')
    expect(isPlain(getChange(w.db, id).failure ?? '')).toBe(true)
    expect(getChange(w.db, id).failure).toContain('it was undone')
})

test('a cancelled run is not a failure for the watch', async () => {
    const w = await setup({
        remote: true,
        files: { '.github/workflows/ci.yml': 'name: ci\n' },
    })
    fakeGithub(w)
    const id = w.findingId()
    await attemptFix(w.env, id)
    const mergedSha = getFinding(w.db, id)?.mergedSha as string
    fakeGithub(w, {
        ci: JSON.stringify([
            {
                headSha: mergedSha,
                status: 'completed',
                conclusion: 'cancelled',
                url: 'https://github.com/TEST/app/actions/runs/1',
                workflowName: 'ci',
            },
        ]),
    })
    const queue = await processQueue(w.ctx, w.env)
    expect(queue.watched[0]?.outcome).not.toBe('red-reverted')
    expect(getFinding(w.db, id)?.state).toBe('merged')
})

test('the watch closes on a green run and keeps the merge when a human commit followed a red one', async () => {
    const w = await setup({
        remote: true,
        files: { '.github/workflows/ci.yml': 'name: ci\n' },
    })
    fakeGithub(w)
    const id = w.findingId()
    await attemptFix(w.env, id)
    const mergedSha = getFinding(w.db, id)?.mergedSha as string
    fakeGithub(w, {
        ci: JSON.stringify([
            {
                headSha: mergedSha,
                status: 'completed',
                conclusion: 'success',
                url: 'https://x/1',
                workflowName: 'ci',
            },
        ]),
    })
    expect((await processQueue(w.ctx, w.env)).watched[0]?.outcome).toBe('green')
    expect(getFinding(w.db, id)?.watch).toBe('green')
    expect(getFinding(w.db, id)?.state).toBe('merged')
})

test('a human commit after the merge keeps a red merge in place', async () => {
    const w = await setup({
        remote: true,
        files: { '.github/workflows/ci.yml': 'name: ci\n' },
    })
    fakeGithub(w)
    const id = w.findingId()
    await attemptFix(w.env, id)
    const mergedSha = getFinding(w.db, id)?.mergedSha as string
    const bare = w.repo.remotePath as string
    w.repo.git('fetch', '-q', 'origin')
    w.repo.git('checkout', '-q', '-B', 'main', 'origin/main')
    const human = w.repo.commit('feat: something else', { 'other.txt': 'x\n' })
    w.repo.git('push', '-q', 'origin', 'main')
    void bare
    fakeGithub(w, {
        ci: JSON.stringify([
            {
                headSha: human,
                status: 'completed',
                conclusion: 'failure',
                url: 'https://x/2',
                workflowName: 'ci',
            },
        ]),
    })
    const queue = await processQueue(w.ctx, w.env)
    expect(queue.watched[0]?.outcome).toBe('red-kept')
    expect(getFinding(w.db, id)?.state).toBe('merged')
    expect(getFinding(w.db, id)?.watch).toBe('red')
    expect(mergedSha).not.toBe(human)
})

test('the queue consumes intents first, then fixes open findings', async () => {
    const w = await setup()
    const id = w.findingId()
    const result = await processQueue(w.ctx, w.env)
    expect(result.attempts.map((a) => a.status)).toEqual(['merged'])
    expect(getFinding(w.db, id)?.state).toBe('merged')
    const again = await processQueue(w.ctx, w.env)
    expect(again.attempts).toEqual([])
})

test('a fix for an update branch is built on that branch and approve merges it there, not into main', async () => {
    const onBranch: Detector = {
        id: 'ci/update-branch-red',
        watcher: 'ci',
        title: 'Update branches do not keep failing',
        applies: () => true,
        async run() {
            return [
                {
                    kind: 'update-branch-red',
                    subject: 'update/packages',
                    severity: 'low',
                    title: 'Update branch update/packages has failed',
                    detail: 'its lockfile is stale',
                    evidence: { branch: 'update/packages', cause: 'lockfile' },
                    fix: 'deterministic',
                    recipe: VERSION_RECIPE,
                },
            ]
        },
    }
    const w = await setup({
        config: `${VERIFY}[policy]\nmode = "propose"\n`,
        detectors: [onBranch],
    })
    w.repo.git('checkout', '-q', '-b', 'update/packages', 'main')
    w.repo.commit('chore: bump', { 'latest.txt': '2.0.0\n' })
    w.repo.git('push', '-q', 'origin', 'update/packages')
    w.repo.git('checkout', '-q', 'wip')
    const id = w.findingId('ci/update-branch-red')
    const result = await attemptFix(w.env, id)
    expect(result.status).toBe('proposed')
    const base = getFinding(w.db, id)?.branch as string
    expect(w.repo.git('show', `${base}:VERSION`).trim()).toBe('2.0.0')
    setIntent(w.db, id, 'approve', { actor: 'user', now: w.ctx.now() })
    expect((await processIntent(w.env, id)).status).toBe('done')
    expect(w.repo.git('show', 'update/packages:VERSION').trim()).toBe('2.0.0')
    expect(w.repo.git('show', 'main:VERSION')).toBe('1.0.0')
})
