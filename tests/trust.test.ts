import { afterEach, expect, test } from 'bun:test'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { actOnChange } from '../src/api/actions.ts'
import { changeOf } from '../src/api/change.ts'
import { projectOf } from '../src/api/home.ts'
import { listAttempts } from '../src/core/attempts.ts'
import { getChange } from '../src/core/changes.ts'
import { setFreedom } from '../src/core/registry.ts'
import { getFinding, setIntent } from '../src/core/finding.ts'
import { eventLabel, intentExit, intentText } from '../src/cli/words.ts'
import { ciMissing, ciNotRunning } from '../src/detectors/ci/missing.ts'
import { DEFAULT_AUTO_MERGE } from '../src/core/policy-defaults.ts'
import { realCtx } from '../src/core/ctx.ts'
import { ENDINGS, addedEnding } from '../src/fix/endings.ts'
import { attemptFix, processIntent, processQueue } from '../src/fix/index.ts'
import { matchesAutoMerge } from '../src/fix/eligibility.ts'
import { skippedOncePerReason } from '../src/fix/phase.ts'
import { detectProof } from '../src/fix/proof.ts'
import { commandEnv } from '../src/fix/sandbox.ts'
import { prBody } from '../src/fix/body.ts'
import {
    type World,
    eventActions,
    fakeGithub,
    makeWorld,
    noLicense,
    proofNames,
    staleVersion,
    VERSION_RECIPE,
} from './fixkit.ts'
import { stubEngine, until } from './stub-engine.ts'
import { git } from './kit.ts'

let world: World | null = null
const secrets: [string, string | undefined][] = []
afterEach(() => {
    world?.cleanup()
    world = null
    for (const [name, was] of secrets.splice(0))
        if (was === undefined) delete process.env[name]
        else process.env[name] = was
})

const VERIFY = '[verify]\ncommand = "sh test.sh"\n'
const WORKFLOW = { '.github/workflows/ci.yml': 'name: ci\non: push\n' }

// Someone else commits on a prepared branch, where the tool keeps it.
function addedByAnother(
    w: World,
    branch: string,
    message: string,
    files: Record<string, string> = {},
): void {
    const dir = w.kept()
    git(dir, 'checkout', '-q', branch)
    for (const [path, text] of Object.entries(files))
        writeFileSync(join(dir, path), text)
    git(dir, 'add', '-A')
    git(dir, 'commit', '-q', '--allow-empty', '-m', message)
    git(dir, 'checkout', '-q', 'main')
}

async function setup(
    options: Parameters<typeof makeWorld>[0] = {},
): Promise<World> {
    world = await makeWorld(options)
    await world.scanAll()
    return world
}

const shown = (w: World) =>
    projectOf(
        {
            db: w.db,
            ctx: w.ctx,
            configDir: join(w.home.path, 'config'),
            version: 'test',
            home: join(w.home.path, 'state'),
            engine: stubEngine(),
        },
        w.app.id,
    )

function takeOwnerCheckout(w: World): void {
    w.repo.git('checkout', '-q', 'main')
    w.repo.git('pull', '-q', '--ff-only', 'origin', 'main')
}

test('a merged finding survives the scan that no longer reports it, stays in what was done and can be undone', async () => {
    const w = await setup()
    const id = w.findingId()
    expect((await attemptFix(w.env, id)).status).toBe('merged')
    takeOwnerCheckout(w)
    await w.scanAll()
    expect(getFinding(w.db, id)?.state).toBe('merged')
    expect((await shown(w)).done.map((item) => item.id)).toContain(id)
    setIntent(w.db, id, 'undo', {
        actor: 'user',
        now: w.ctx.now(),
        reason: 'changed my mind',
    })
    expect((await processIntent(w.env, id)).status).toBe('done')
    expect(w.online('VERSION')).toBe('1.0.0')
    expect(eventActions(w.db, id)).toContain('reverted')
})

test('a merged-alone finding is resolved by a scan only after seven days', async () => {
    const w = await setup()
    const id = w.findingId()
    await attemptFix(w.env, id)
    takeOwnerCheckout(w)
    w.clock.at = new Date(w.clock.at.getTime() + 6 * 24 * 3_600_000)
    await w.scanAll()
    expect(getFinding(w.db, id)?.state).toBe('merged')
    w.clock.at = new Date(w.clock.at.getTime() + 2 * 24 * 3_600_000)
    await w.scanAll()
    expect(getFinding(w.db, id)?.state).toBe('resolved')
})

test('a merge that the detectors no longer report is still reverted when its CI turns red', async () => {
    const w = await setup({ remote: true, files: WORKFLOW })
    fakeGithub(w)
    const id = w.findingId()
    expect((await attemptFix(w.env, id)).status).toBe('merged')
    const mergedSha = getFinding(w.db, id)?.mergedSha as string
    w.repo.git('fetch', '-q', 'origin')
    w.repo.git('checkout', '-q', '-B', 'main', 'origin/main')
    await w.scanAll()
    expect(getFinding(w.db, id)?.state).toBe('merged')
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
    const queue = await processQueue(w.ctx, w.env)
    expect(queue.watched[0]?.outcome).toBe('red-reverted')
    expect(eventActions(w.db, id)).toContain('reverted_by_watch')
})

const FIX = 'cp latest.txt VERSION'

const AGENT_OFF = '[policy]\nagentAutoMerge = false\n'

test('an agent-written fix is only proposed when agentAutoMerge is off', async () => {
    const w = await setup({
        detectors: [staleVersion(VERSION_RECIPE, 'agent'), noLicense],
        config: VERIFY,
        globalConfig: AGENT_OFF,
    })
    w.stub.mode('success', FIX)
    const result = await attemptFix(w.env, w.findingId())
    expect(result.status).toBe('proposed')
    expect(result.reason).toContain('agentAutoMerge')
    expect(w.online('VERSION')).toBe('1.0.0')
})

test('an agent repair step on a recipe fix also keeps it from merging alone', async () => {
    const broken = {
        commands: [['find', 'VERSION', '-delete']],
        allowedPaths: ['VERSION'],
    }
    const w = await setup({
        detectors: [staleVersion(broken), noLicense],
        config: VERIFY,
        globalConfig: AGENT_OFF,
    })
    w.stub.mode('success', FIX)
    const result = await attemptFix(w.env, w.findingId())
    expect(result.status).toBe('proposed')
    expect(result.reason).toContain('agentAutoMerge')
})

const TESTED = {
    'src/a.test.ts':
        "import { expect, test } from 'bun:test'\ntest('a', () => {\n    expect(1).toBe(1)\n    expect(2).toBe(2)\n})\n",
    'src/b.test.ts':
        "import { expect, test } from 'bun:test'\ntest('b', () => {\n    expect(3).toBe(3)\n})\n",
}

test('an agent that removes assertions from a test file is refused in plain words', async () => {
    const w = await setup({
        detectors: [staleVersion(VERSION_RECIPE, 'agent'), noLicense],
        config: VERIFY,
        files: TESTED,
    })
    w.stub.mode(
        'success',
        `${FIX}; printf "import { expect, test } from 'bun:test'\\ntest('a', () => {\\n    expect(1).toBe(1)\\n})\\n" > src/a.test.ts; find src/b.test.ts -delete`,
    )
    const id = w.findingId()
    const result = await attemptFix(w.env, id)
    expect(result.status).toBe('failed_gate')
    const gate = proofNames(w.db, id).find(
        (p) => p.name === 'gate:test-integrity',
    )
    expect(gate?.ok).toBe(false)
    expect(gate?.detail).toContain('the agent changed 2 test files')
    expect(gate?.detail).toContain('src/a.test.ts has 1 assertion instead of 2')
    expect(result.reason).toContain('weakened the tests')
    expect(w.online('VERSION')).toBe('1.0.0')
})

test('a change that waits because the AI changed a check says so', async () => {
    const w = await setup({
        detectors: [staleVersion(VERSION_RECIPE, 'agent'), noLicense],
        config: VERIFY,
        globalConfig: '[policy]\nagentAutoMerge = true\n',
        files: TESTED,
    })
    w.app = setFreedom(w.db, w.ctx, w.app, 'everything')
    w.stub.mode('success', `${FIX}; echo "// kept" >> src/a.test.ts`)
    const id = w.findingId()
    await attemptFix(w.env, id)
    expect(getChange(w.db, id).failure).toBe(
        'It did not go online by itself: the AI also changed the checks of your app, so they alone cannot prove it.',
    )
})

test('an agent that only adds to a test file is flagged amber and stays proposed even with agentAutoMerge on', async () => {
    const w = await setup({
        detectors: [staleVersion(VERSION_RECIPE, 'agent'), noLicense],
        config: VERIFY,
        globalConfig: '[policy]\nagentAutoMerge = true\n',
        files: TESTED,
    })
    w.stub.mode('success', `${FIX}; echo "// kept" >> src/a.test.ts`)
    const id = w.findingId()
    const result = await attemptFix(w.env, id)
    expect(result.status).toBe('proposed')
    expect(result.reason).toContain('amber')
    const gate = proofNames(w.db, id).find(
        (p) => p.name === 'gate:test-integrity',
    )
    expect(gate?.ok).toBe(true)
    expect(gate?.level).toBe('amber')
    expect(gate?.detail).toContain('the agent changed 1 test file')
})

test('a proof command cannot read secrets from the daemon environment', async () => {
    const dump = join(process.env.TMPDIR ?? '/tmp', `trust-env-${process.pid}`)
    for (const name of [
        'MAINTAIN_TEST_SECRET',
        'GH_TOKEN',
        'ANTHROPIC_API_KEY',
    ])
        secrets.push([name, process.env[name]])
    process.env.MAINTAIN_TEST_SECRET = 'hunter2-secret'
    process.env.GH_TOKEN = 'ghp_nottherealtoken'
    process.env.ANTHROPIC_API_KEY = 'sk-ant-nottherealkey'
    const script = `#!/bin/sh
env > ${dump}
[ -f VERSION ] || exit 1
n=$(cat tests/passing.txt)
echo " $n pass"
`
    const w = await setup({ files: { 'test.sh': script } })
    const id = w.findingId()
    expect((await attemptFix(w.env, id)).status).toBe('merged')
    expect(existsSync(dump)).toBe(true)
    const seen = readFileSync(dump, 'utf8')
    expect(seen).not.toContain('MAINTAIN_TEST_SECRET')
    expect(seen).not.toContain('hunter2-secret')
    expect(seen).not.toContain('GH_TOKEN')
    expect(seen).not.toContain('ANTHROPIC')
    expect(seen).toContain('CI=1')
    expect(seen).toMatch(/HOME=\S*\.scratch\/home/)
})

test('approve reruns every gate when the branch has moved, asks again, then merges', async () => {
    const w = await setup({ config: `${VERIFY}[policy]\nmode = "propose"\n` })
    const id = w.findingId()
    await attemptFix(w.env, id)
    const branch = getFinding(w.db, id)?.branch as string
    addedByAnother(w, branch, 'chore: same content again')
    setIntent(w.db, id, 'approve', { actor: 'user', now: w.ctx.now() })
    const asked = await processIntent(w.env, id)
    expect(asked).toMatchObject({
        status: 'skipped',
        ending: ENDINGS.othersAdded,
    })
    expect(w.online('VERSION')).not.toBe('1.0.1')
    expect((await processIntent(w.env, id)).status).toBe('done')
    expect(w.online('VERSION')).toBe('1.0.1')
    expect(eventActions(w.db, id)).toContain('approve_reproved')
})

test('a line someone adds in the README of a waiting update is proven with it, then asked again', async () => {
    const w = await setup({ config: `${VERIFY}[policy]\nmode = "propose"\n` })
    const id = w.findingId()
    await attemptFix(w.env, id)
    const branch = getFinding(w.db, id)?.branch as string
    addedByAnother(w, branch, 'docs: say hello', { 'README.md': 'hello\n' })
    setIntent(w.db, id, 'approve', { actor: 'user', now: w.ctx.now() })
    expect(await processIntent(w.env, id)).toMatchObject({
        status: 'skipped',
        ending: ENDINGS.othersAdded,
    })
    expect(getFinding(w.db, id)?.state).toBe('proposed')
    expect((await processIntent(w.env, id)).status).toBe('done')
    expect(w.online('README.md')).toBe('hello')
    expect(w.online('VERSION')).toBe('1.0.1')
})

const told = (...red: string[]) =>
    addedEnding(
        red.map((name) => ({ name, ok: false, detail: '', durationMs: 0 })),
    )

test('what someone added is told as what it is, not as checks that fail', () => {
    expect(told('gate:no-secret')).toBe(ENDINGS.othersSecret)
    expect(told('gate:size')).toBe(ENDINGS.othersMore)
    expect(told('gate:proof')).toBe(ENDINGS.othersBroke)
    expect(told()).toBe(ENDINGS.othersUnchecked)
})

test('approve refuses a moved branch that touches a file the fix may not', async () => {
    const w = await setup({ config: `${VERIFY}[policy]\nmode = "propose"\n` })
    const id = w.findingId()
    await attemptFix(w.env, id)
    const branch = getFinding(w.db, id)?.branch as string
    addedByAnother(w, branch, 'chore: a harmless follow-up', {
        '.maintain.toml': `${VERIFY}# hello\n`,
    })
    setIntent(w.db, id, 'approve', { actor: 'user', now: w.ctx.now() })
    const approved = await processIntent(w.env, id)
    expect(approved.status).toBe('skipped')
    expect(approved.reason).toContain('after it was proven')
    expect(approved.reason).toContain('.maintain.toml')
    expect(approved.ending).toBe(ENDINGS.othersMore)
    expect(w.online('VERSION')).toBe('1.0.0')
    expect(eventActions(w.db, id)).toContain('approve_blocked')
})

test('approve refuses a moved branch whose new commit breaks the app', async () => {
    const w = await setup({ config: `${VERIFY}[policy]\nmode = "propose"\n` })
    const id = w.findingId()
    await attemptFix(w.env, id)
    const branch = getFinding(w.db, id)?.branch as string
    addedByAnother(w, branch, 'chore: break it', { 'tests/passing.txt': '1\n' })
    setIntent(w.db, id, 'approve', { actor: 'user', now: w.ctx.now() })
    const approved = await processIntent(w.env, id)
    expect(approved.status).toBe('skipped')
    expect(approved.reason).toContain('after it was proven')
    expect(w.online('VERSION')).toBe('1.0.0')
    expect(getFinding(w.db, id)?.state).toBe('needs_you')
    const api = { ...w.env, version: '1' } as unknown as Parameters<
        typeof actOnChange
    >[0]
    expect(await changeOf(api, id)).toMatchObject({
        state: 'failed',
        failure: {
            sentence:
                'Someone else changed what was prepared and its checks now fail, so it did not go online.',
            next: 'Ask it to try again, which is done apart and leaves their work where it is, or give up on it.',
        },
    })
    expect(actOnChange(api, id, 'online', {})).rejects.toThrow('not waiting')
    const becomes = (state: string) =>
        until(state, async () => (await changeOf(api, id))?.state === state)
    const theirs = git(w.kept(), 'rev-parse', branch)
    await actOnChange(api, id, 'retry', {})
    await becomes('ready')
    expect(git(w.kept(), 'rev-parse', branch)).toBe(theirs)
    expect(getFinding(w.db, id)?.branch).toBe(`${branch}-2`)
    expect((await changeOf(api, id))?.why).toContain('left as it was')
    await actOnChange(api, id, 'online', {})
    await becomes('online')
    expect(w.online('VERSION')).toBe('1.0.1')
})

test('approve on a unmoved branch merges exactly the proven commit through the pull request', async () => {
    const w = await setup({
        remote: true,
        files: WORKFLOW,
        config: `${VERIFY}[policy]\nmode = "propose"\n`,
    })
    fakeGithub(w)
    const id = w.findingId()
    await attemptFix(w.env, id)
    const head = listAttempts(w.db, id)[0]?.headSha ?? undefined
    setIntent(w.db, id, 'approve', { actor: 'user', now: w.ctx.now() })
    expect((await processIntent(w.env, id)).status).toBe('done')
    const merge = w.gh.calls.find((c) => c.args[1] === 'merge')
    expect(merge?.args).toContain('--match-head-commit')
    expect(merge?.args[merge.args.indexOf('--match-head-commit') + 1]).toBe(
        head,
    )
})

test('a second attempt reuses the open pull request of its branch and updates it', async () => {
    const w = await setup({
        remote: true,
        files: WORKFLOW,
        config: `${VERIFY}[policy]\nmode = "propose"\n`,
    })
    const github = fakeGithub(w, { existing: true })
    const id = w.findingId()
    expect((await attemptFix(w.env, id)).status).toBe('proposed')
    expect(github.edited).toEqual(['https://github.com/TEST/app/pull/9'])
    expect(listAttempts(w.db, id)[0]?.prUrl).toBe(
        'https://github.com/TEST/app/pull/9',
    )
})

test('a command gets an allow list of the environment, a scratch home and CI=1', async () => {
    const w = await setup()
    const env = commandEnv(
        w.env,
        { EXTRA: 'yes' },
        {
            PATH: '/bin',
            LANG: 'C',
            GH_TOKEN: 'x',
            ANTHROPIC_API_KEY: 'y',
            HOME: '/home/me',
        },
    )
    expect(env).toEqual({
        PATH: '/bin',
        LANG: 'C',
        EXTRA: 'yes',
        HOME: join(w.env.home, 'work', 'default.scratch', 'home'),
        CI: '1',
    })
})

function project(files: Record<string, string>): string {
    const dir = mkdtempSync(join(tmpdir(), 'trust-proof-'))
    for (const [name, text] of Object.entries(files)) {
        mkdirSync(join(dir, name, '..'), { recursive: true })
        writeFileSync(join(dir, name), text)
    }
    return dir
}

test('a Bun project with tests and no lockfile gets bun test as its proof', async () => {
    const ctx = realCtx({ quiet: true })
    const bunTest = "import { test } from 'bun:test'\ntest('a', () => {})\n"
    for (const extra of ['bunfig.toml', 'notes.txt'])
        expect(
            await detectProof(
                ctx,
                project({
                    'package.json': '{}',
                    'a.test.ts': bunTest,
                    [extra]: '',
                }),
            ),
        ).toMatchObject({ argv: ['bun', 'test'], strength: 'strong' })
    expect(
        await detectProof(
            ctx,
            project({ 'package.json': '{}', 'a.test.js': 'x\n' }),
            undefined,
            ['bun'],
        ),
    ).toMatchObject({ argv: ['bun', 'test'], strength: 'strong' })
    expect(
        await detectProof(
            ctx,
            project({
                'package.json': '{}',
                'package-lock.json': '{}',
                'a.test.ts': bunTest,
            }),
        ),
    ).toMatchObject({ strength: 'none' })
})

test('a missing CI workflow is checked by parsing the workflow, and its own not-running finding does not count against it', async () => {
    const w = await setup({
        detectors: [ciMissing, ciNotRunning],
        config: VERIFY,
        files: { 'package.json': '{"scripts":{"test":"sh test.sh"}}' },
    })
    const row = w.db
        .query<{ id: string }, []>(
            "SELECT id FROM findings WHERE detector = 'ci/missing'",
        )
        .get()
    expect(row).toBeTruthy()
    const id = row?.id as string
    const result = await attemptFix(w.env, id)
    expect(['merged', 'proposed']).toContain(result.status)
    const gates = proofNames(w.db, id)
    const clean = gates.find((p) => p.name === 'gate:detector-clean')
    expect(clean?.ok).toBe(true)
    expect(clean?.detail).toContain('parsed as a workflow')
    expect(gates.find((p) => p.name === 'gate:no-new-findings')?.ok).toBe(true)
})

test('a gate that could not run is shown as not run and never as passed', async () => {
    const w = await setup({
        config: '',
        files: { 'test.sh': '', 'tests/passing.txt': '' },
    })
    w.db.query('UPDATE apps SET id = id').run()
    const id = w.findingId()
    const result = await attemptFix(w.env, id)
    const gates = proofNames(w.db, id)
    const gate = gates.find((p) => p.name === 'gate:proof')
    expect(gate?.level).toBe('not-run')
    expect(gate?.detail).toContain('not run')
    const body = prBody({
        finding: getFinding(w.db, id)!,
        how: 'recipe',
        proofs: gates,
        diff: { files: [], total: { added: 0, removed: 0 } },
        branch: 'b',
        base: 'main',
        hasWatch: false,
        mergeNote: '',
        summary: null,
    })
    expect(body).toMatch(/gate:proof \| not run/)
    expect(result.status).not.toBe('failed_gate')
})

const done = (attempt: string, reason: string | null = null) => ({
    findingId: 'abcdef0123456789',
    intent: 'fix',
    status: 'done' as const,
    reason,
    attempt: attempt as 'merged',
})

test('the fix command speaks plainly and exits by outcome', () => {
    expect(intentText('abcdef0123456789', 'fix', done('merged'))).toBe(
        'abcdef01: fixed and merged',
    )
    expect(intentText('abcdef0123456789', 'fix', done('proposed'))).toBe(
        'abcdef01: fix proposed',
    )
    expect(
        intentText(
            'abcdef0123456789',
            'fix',
            done('failed_gate', "the app's own checks fail after the change"),
        ),
    ).toBe("abcdef01: fix refused: the app's own checks fail after the change")
    expect(
        ['merged', 'proposed', 'failed_gate', 'skipped', 'parked'].map(
            (status) => intentExit('fix', done(status)),
        ),
    ).toEqual([0, 0, 1, 3, 3])
})

test('the log names the proof behind each proof event', () => {
    const base = {
        id: 1,
        ts: 't',
        appId: 'a',
        findingId: 'f',
        actor: 'runner' as const,
        findingTitle: null,
    }
    expect(
        eventLabel({
            ...base,
            action: 'proof_passed',
            detail: { name: 'gate:paths' },
        }),
    ).toBe('proof_passed gate:paths')
    expect(eventLabel({ ...base, action: 'merged', detail: null })).toBe(
        'merged',
    )
})

const skip = (findingId: string, reason: string) => ({
    findingId,
    status: 'skipped' as const,
    reason,
    attempt: null,
})

test('a skip reason is reported once, however many apps it hit', () => {
    expect(
        skippedOncePerReason([
            skip('a', 'everything is paused'),
            skip('b', 'everything is paused'),
            skip('c', 'the daily agent budget is spent'),
        ]),
    ).toEqual([
        'fix skipped for 2 findings: everything is paused',
        'fix skipped for 1 finding: the daily agent budget is spent',
    ])
})

test('no-gitignore is merged alone by default', () => {
    expect(
        matchesAutoMerge(DEFAULT_AUTO_MERGE, {
            watcher: 'hygiene',
            detector: 'hygiene/no-gitignore',
            kind: 'hygiene',
            evidence: {},
        }),
    ).toBe(true)
})
