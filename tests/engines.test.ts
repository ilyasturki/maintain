import { expect, test } from 'bun:test'
import {
    chmodSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    rmSync,
    utimesSync,
    writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { claudeEngine, parseUsage } from '../src/agent/claude.ts'
import {
    codexEngine,
    parseLimits,
    parseRetry,
    unwrapShell,
    strictSchema,
    withoutNulls,
} from '../src/agent/codex.ts'
import { claudeSecrets } from '../src/agent/credentials.ts'
import type { Engine, EngineEvent, RunRequest } from '../src/agent/engine.ts'
import {
    chooseEngine,
    chosenEngine,
    engineReady,
    statusOf,
    chosenId,
    engineNamed,
    noteOutcome,
} from '../src/agent/select.ts'
import { narrator, sentenceOf } from '../src/agent/narrate.ts'
import {
    aiStop,
    noteActive,
    recordAllowance,
    overShare,
} from '../src/core/allowance.ts'
import { pickEngine } from '../src/api/ai.ts'
import { openDb } from '../src/core/db.ts'
import { runEventsAfter } from '../src/core/live.ts'
import { DEFAULT_AI } from '../src/core/settings.ts'
import { FIX_SCHEMA, type JsonSchema } from '../src/agent/schema.ts'
import {
    type FakeCtx,
    type FakeExecHandler,
    fakeCtx,
    realCtx,
} from '../src/core/ctx.ts'
import { JOB_SCHEMA } from '../src/jobs/agent.ts'
import { REVIEW_SCHEMA } from '../src/review/prompts.ts'
import { stubEngine } from './stub-engine.ts'

const fixture = (name: string): string =>
    readFileSync(join(import.meta.dir, 'fixtures', 'agent', name), 'utf8')

const request = (more: Partial<RunRequest> = {}): RunRequest => ({
    cwd: '/work/TEST-greet',
    prompt: 'p',
    schema: FIX_SCHEMA,
    access: 'edit',
    model: 'haiku',
    budgetUsd: 0.25,
    timeoutMs: 10_000,
    ...more,
})

const replay = (stdout: string, more: object = {}) => {
    const handler: FakeExecHandler = (args) =>
        args[0] === 'debug' ? { stdout: '{"models":[]}' }
        : args[0] === 'mcp' ? { stdout: '[]' }
        : { stdout, ...more }
    return { exec: new Proxy({}, { get: () => handler }) }
}

const runs = (ctx: FakeCtx) =>
    ctx.calls.flatMap((call) =>
        call.kind === 'exec' && ['-p', 'exec'].includes(call.args[0] ?? '') ?
            [call]
        :   [],
    )

async function events(
    engine: Engine,
    asked: RunRequest = request(),
): Promise<EngineEvent[]> {
    return Array.fromAsync(engine.run(asked))
}

const done = (all: EngineEvent[]) => {
    const last = all.at(-1)
    if (last?.type !== 'done') throw new Error('no done event')
    return last
}

const steps = (all: EngineEvent[]) =>
    all.flatMap((event) =>
        event.type === 'tool' ? [`${event.name} ${event.target}`] : [],
    )

test('a recorded claude run gives its session, tools, allowance and answer', async () => {
    const raw: string[] = []
    const all = await events(
        claudeEngine(fakeCtx(replay(fixture('claude-stream.jsonl')))),
        request({ onRaw: (line) => raw.push(line) }),
    )
    expect(all[0]).toMatchObject({ type: 'started' })
    expect(steps(all)).toEqual(['Read greeting.js', 'Edit greeting.js'])
    expect(all).toContainEqual({
        type: 'limit',
        reached: false,
        window: 'week',
        usedPercent: 4,
        resetsAt: '2026-12-29T15:00:00.000Z',
    })
    expect(done(all)).toMatchObject({
        ok: true,
        answer: { status: 'fixed' },
        sessionId: 'e24327ec-59d0-4aef-921a-7d1711b6b8ef',
    })
    expect(done(all).costUsd).toBeGreaterThan(0)
    expect(raw).toHaveLength(
        fixture('claude-stream.jsonl').trim().split('\n').length,
    )
})

test('a recorded codex run gives the same events, with a cost from its tokens', async () => {
    const all = await events(
        codexEngine(fakeCtx(replay(fixture('codex-exec.jsonl')))),
    )
    expect(all[0]).toMatchObject({ type: 'started' })
    expect(steps(all)).toContain('run cat greeting.js')
    expect(all).toContainEqual({
        type: 'command',
        command: 'cat greeting.js',
        exitCode: 0,
    })
    expect(done(all)).toMatchObject({
        ok: true,
        answer: { status: 'fixed' },
        tokens: { input: 10_108, cached: 39_102, output: 488 },
    })
    expect(done(all).costUsd).toBeCloseTo(0.001_646, 6)
})

test('a codex model with no listed price still counts against a key', async () => {
    const all = await events(
        codexEngine(fakeCtx(replay(fixture('codex-exec.jsonl')))),
        request({ model: 'gpt-next' }),
    )
    expect(done(all).costUsd).toBeCloseTo(0.116_025, 6)
})

test('a session that is gone is told apart from a failure', async () => {
    const claude = await events(
        claudeEngine(
            fakeCtx(
                replay(
                    '{"type":"result","subtype":"error_during_execution","is_error":true,"startup_failure_reason":"resume_target_not_found"}',
                    { code: 1 },
                ),
            ),
        ),
        request({ resume: 'gone' }),
    )
    const codex = await events(
        codexEngine(
            fakeCtx(
                replay('', {
                    code: 1,
                    stderr: 'Error: thread/resume failed: no rollout found for thread id gone',
                }),
            ),
        ),
        request({ resume: 'gone' }),
    )
    expect(done(claude)).toMatchObject({ failure: 'no-session' })
    expect(done(codex)).toMatchObject({ failure: 'no-session' })
})

test('both engines take the same request, resumed or not', async () => {
    const ctx = fakeCtx(replay(''))
    await events(claudeEngine(ctx), request({ resume: 'abc', access: 'read' }))
    await events(codexEngine(ctx), request({ resume: 'abc' }))
    const [claude, codex] = runs(ctx).map((call) => call.args)
    expect(claude?.join(' ')).toContain('--resume abc')
    expect(codex?.slice(-4)).toEqual(['resume', 'abc', '--', 'p'])
    expect(codex).toContain('gpt-6-luna')
    expect(codex?.join(' ')).toContain('":workspace_roots"="write"')
})

test('an engine gets its own key and no other secret', async () => {
    const ctx = fakeCtx(replay(''))
    const sourceEnv = {
        PATH: '/bin',
        GITHUB_TOKEN: 'x',
        ANTHROPIC_API_KEY: 'left-behind',
    }
    await events(
        claudeEngine(ctx, { sourceEnv, secrets: { apiKey: 'TEST-a' } }),
    )
    await events(codexEngine(ctx, { sourceEnv, secrets: { apiKey: 'TEST-o' } }))
    const envs = runs(ctx).map((call) => call.opts?.env)
    expect(envs).toEqual([
        { CI: '1', PATH: '/bin', ANTHROPIC_API_KEY: 'TEST-a' },
        { CI: '1', PATH: '/bin', CODEX_API_KEY: 'TEST-o' },
    ])
})

test('the allowance is read from claude /usage and codex rate limits', () => {
    const now = new Date(2026, 11, 22, 10, 0)
    expect(
        parseUsage(
            'Current session: 12% used · resets 2:30pm (Europe/Paris)\nCurrent week (all models): 5% used · day 1 of 7 · resets Dec 29, 4pm (Europe/Paris)\nCurrent week (Fable): 0% used',
            now,
        ),
    ).toEqual([
        {
            window: 'short',
            usedPercent: 12,
            resetsAt: new Date(2026, 11, 22, 14, 30).toISOString(),
        },
        {
            window: 'week',
            usedPercent: 5,
            resetsAt: new Date(2026, 11, 29, 16, 0).toISOString(),
        },
    ])
    expect(
        parseLimits({
            rateLimits: {
                primary: {
                    usedPercent: 1,
                    windowDurationMins: 300,
                    resetsAt: 1_797_977_612,
                },
                secondary: { usedPercent: 34, windowDurationMins: 10_080 },
            },
        }),
    ).toEqual([
        {
            window: 'short',
            usedPercent: 1,
            resetsAt: new Date(1_797_977_612_000).toISOString(),
        },
        { window: 'week', usedPercent: 34, resetsAt: null },
    ])
    expect(parseRetry('try again in 1 day 2 hours.', now)).toBe(
        new Date(now.getTime() + 26 * 3_600_000).toISOString(),
    )
})

test('a command is read out of the shell codex wraps it in', () => {
    expect(unwrapShell("/bin/bash -lc 'cat greeting.js'")).toBe(
        'cat greeting.js',
    )
    expect(unwrapShell('/bin/bash -lc "echo \\"a\\" \\$HOME"')).toBe(
        'echo "a" $HOME',
    )
    expect(unwrapShell('ls -la')).toBe('ls -la')
})

test('codex status asks the program on an input held open until it answers', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'maintain-engines-'))
    const bin = join(dir, 'codex')
    await Bun.write(
        bin,
        `#!/bin/sh
[ "$1" = --version ] && { echo codex-cli 0.179.0; exit 0; }
read -r a; read -r b; read -r c; read -r d
echo '{"id":1,"result":{"account":{"type":"chatgpt","email":"a@test.invalid","planType":"plus"}}}'
echo '{"id":2,"result":{"data":[{"id":"gpt-6.2-sol"},{"id":"secret","hidden":true}]}}'
cat >/dev/null
`,
    )
    Bun.spawnSync(['chmod', '+x', bin])
    const ctx = realCtx({ quiet: true })
    const signedIn = await codexEngine(ctx, { bin }).status()
    expect(signedIn).toMatchObject({
        signedIn: true,
        billing: 'plan',
        plan: 'plus',
        models: ['gpt-6.2-sol'],
        problem: null,
    })
    const keyed = await codexEngine(ctx, {
        bin,
        secrets: { apiKey: 'TEST-o' },
    }).status()
    expect(keyed).toMatchObject({
        billing: 'key',
        account: null,
        note: 'Your API key pays for this, not your plan.',
    })
    rmSync(dir, { recursive: true })
})

// Codex refuses a schema that leaves any of these open.
function loose(schema: JsonSchema, at = '$'): string[] {
    if (schema.anyOf) return schema.anyOf.flatMap((option) => loose(option, at))
    const own = [
        ...(schema.type ? [] : [`${at}: no type`]),
        ...(schema.properties && schema.additionalProperties !== false ?
            [`${at}: open object`]
        :   []),
        ...Object.keys(schema.properties ?? {})
            .filter((key) => !schema.required?.includes(key))
            .map((key) => `${at}.${key}: optional`),
    ]
    return [
        ...own,
        ...Object.entries(schema.properties ?? {}).flatMap(([key, child]) =>
            loose(child, `${at}.${key}`),
        ),
        ...(schema.items ? loose(schema.items, `${at}[]`) : []),
    ]
}

test('every answer schema is one codex accepts', () => {
    expect(
        [FIX_SCHEMA, REVIEW_SCHEMA, JOB_SCHEMA].flatMap((s) =>
            loose(strictSchema(s)),
        ),
    ).toEqual([])
})

test('an optional field codex leaves empty is left out of the answer', () => {
    const answer = {
        items: [{ title: 't', where: null, check: null, file: 'a.js' }],
    }
    expect(withoutNulls(REVIEW_SCHEMA, answer)).toEqual({
        items: [{ title: 't', file: 'a.js' }],
    })
})

const SIGNED_IN = {
    stdout: '{"loggedIn":true,"authMethod":"claude.ai","subscriptionType":"max"}',
}
const AI_ENV = (
    files: Record<string, string> = {},
    exec: Record<string, FakeExecHandler> = {},
    now?: string,
) => {
    const db = openDb(':memory:')
    const ctx = fakeCtx({
        files,
        ...(now ? { now } : {}),
        exec: {
            'claude --version': { stdout: '2.1.0' },
            'claude auth status': {
                code: 1,
                stdout: '{"loggedIn":false}',
            },
            'codex --version': { stdout: 'codex-cli 1' },
            'codex app-server': { code: 1 },
            ...exec,
        },
    })
    return { db, ctx, configDir: '/c' }
}

test('the named engine wins over the order of preference', async () => {
    const env = AI_ENV({ '/c/config.toml': '[ai]\nengine = "codex"\n' })
    expect(await chosenId(env)).toBe('codex')
    chooseEngine(env.db, 'claude')
    expect(await chosenId(env)).toBe('claude')
})

test('when the AI in use signs out, work waits and nothing goes to the other one', async () => {
    let claudeSignedIn = true
    const sent: string[] = []
    const ctx = fakeCtx({
        exec: {
            'claude --version': { stdout: '2.1.0' },
            'claude auth status': () => ({
                stdout: `{"loggedIn":${claudeSignedIn},"authMethod":"claude.ai","subscriptionType":"max"}`,
            }),
            'codex --version': { stdout: 'codex-cli 1' },
            'codex app-server': {
                stdout: '{"id":1,"result":{"account":{"type":"chatgpt","email":"a@test.invalid","planType":"plus"}}}\n{"id":2,"result":{"data":[]}}\n',
            },
            'codex exec': () => {
                sent.push('codex')
                return { code: 1 }
            },
        },
    })
    const env = { db: openDb(':memory:'), ctx, configDir: '/c' }
    expect(await chosenId(env)).toBe('claude')
    expect(await statusOf(env, 'codex')).toMatchObject({ signedIn: true })
    claudeSignedIn = false
    expect(await engineReady(env, true)).toBe(false)
    expect((await chosenEngine(env)).id).toBe('claude')
    expect(sent).toEqual([])
    chooseEngine(env.db, 'codex')
    expect(await engineReady(env, true)).toBe(true)
})

test('a key file others can read is refused, with the command that fixes it', async () => {
    const file = join(mkdtempSync(join(tmpdir(), 'key-')), 'key')
    writeFileSync(file, 'TEST-key\n', { mode: 0o644 })
    const settings = { ...DEFAULT_AI, claude: { apiKeyFile: file } }
    const open = await claudeSecrets(settings)
    expect(open.secrets).toEqual({})
    expect(open.problem?.command).toBe(`chmod 600 '${file}'`)
    chmodSync(file, 0o600)
    expect((await claudeSecrets(settings)).secrets).toEqual({
        apiKey: 'TEST-key',
    })
})

test('keys in the environment are taken out before anything else is started', async () => {
    const env = { CODEX_API_KEY: 'TEST-c', PATH: '/bin' }
    // A key once held is never let go: held in a copy of the module of its own.
    const copy: string = '../src/agent/credentials.ts?held'
    const own: typeof import('../src/agent/credentials.ts') = await import(copy)
    own.holdSecrets(env)
    expect(env).toEqual({ PATH: '/bin' } as typeof env)
    expect((await own.codexSecrets(DEFAULT_AI)).secrets).toEqual({
        apiKey: 'TEST-c',
    })
})

const REFUSAL = { ok: false, failure: 'signed-out' }

test('a claude that drops the plan sign-in is said in plain words until it changes', async () => {
    let version = '9.0.0'
    const env = AI_ENV()
    const ctx = fakeCtx({
        exec: {
            'claude --version': () => ({ stdout: version }),
            'claude auth status': {
                stdout: '{"loggedIn":true,"authMethod":"claude.ai","subscriptionType":"max"}',
            },
        },
    })
    const named = await engineNamed({ ...env, ctx }, 'claude')
    await noteOutcome(env.db, named, REFUSAL)
    const before = await named.status()
    expect(before.signedIn).toBe(false)
    expect(before.problem?.sentence).toContain('no longer works on your plan')
    version = '9.0.1'
    expect((await named.status()).signedIn).toBe(true)
    version = '9.0.0'
    expect((await named.status()).signedIn).toBe(false)
    chooseEngine(env.db, 'claude')
    expect((await named.status()).signedIn).toBe(true)
})

test('what a run learnt of one account is not said of the next', async () => {
    const env = AI_ENV({}, { 'claude auth status': SIGNED_IN })
    const running = await engineNamed(env, 'claude')
    chooseEngine(env.db, 'claude')
    await noteOutcome(env.db, running, REFUSAL)
    const next = await engineNamed(env, 'claude')
    expect((await next.status()).signedIn).toBe(true)
    await noteOutcome(env.db, next, REFUSAL)
    expect((await next.status()).signedIn).toBe(false)
})

test('a refused plan is not taken for another account signed in elsewhere', async () => {
    let email = 'a@example.org'
    const env = AI_ENV(
        {},
        {
            'claude auth status': () => ({
                stdout: JSON.stringify({
                    loggedIn: true,
                    authMethod: 'claude.ai',
                    email,
                }),
            }),
        },
    )
    const named = await engineNamed(env, 'claude')
    await noteOutcome(env.db, named, REFUSAL)
    expect((await named.status()).signedIn).toBe(false)
    email = 'b@example.org'
    expect((await named.status()).signedIn).toBe(true)
})

test('a refused key of the settings is tried again the next day', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'maintain-key-'))
    const file = join(dir, 'key')
    writeFileSync(file, 'TEST-key', { mode: 0o600 })
    const db = openDb(':memory:')
    const on = async (day: string) => {
        const { ctx, configDir } = AI_ENV(
            { '/c/config.toml': `[ai.claude]\napiKeyFile = "${file}"\n` },
            {
                'claude auth status': {
                    stdout: '{"loggedIn":true,"authMethod":"api_key"}',
                },
            },
            `${day}T12:00:00.000Z`,
        )
        return engineNamed({ db, ctx, configDir }, 'claude')
    }
    try {
        await noteOutcome(db, await on('2026-12-29'), REFUSAL)
        const refused = await (await on('2026-12-29')).status()
        expect(refused).toMatchObject({ signedIn: false, billing: 'key' })
        expect((await (await on('2026-12-30')).status()).signedIn).toBe(true)
    } finally {
        rmSync(dir, { recursive: true })
    }
})

test('a ChatGPT sign-in its program rewrote during the run is still the refused one', async () => {
    const home = mkdtempSync(join(tmpdir(), 'maintain-codex-'))
    const auth = join(home, 'auth.json')
    writeFileSync(auth, '{}')
    mkdirSync(join(home, 'keys'))
    writeFileSync(join(home, 'keys/codex'), '')
    const before = process.env.CODEX_HOME
    process.env.CODEX_HOME = home
    try {
        const made = AI_ENV(
            {},
            {
                'codex app-server': {
                    stdout: '{"id":1,"result":{"account":{"type":"chatgpt","email":"a@example.org","planType":"plus"}}}\n{"id":2,"result":{"data":[]}}\n',
                },
            },
        )
        const env = { ...made, configDir: home }
        const running = await engineNamed(env, 'codex')
        utimesSync(auth, 1, 1)
        await noteOutcome(env.db, running, REFUSAL)
        const next = await engineNamed(env, 'codex')
        expect((await next.status()).signedIn).toBe(false)
        utimesSync(auth, 2, 2)
        expect((await next.status()).signedIn).toBe(true)
    } finally {
        if (before === undefined) delete process.env.CODEX_HOME
        else process.env.CODEX_HOME = before
        rmSync(home, { recursive: true })
    }
})

const saidOf = (name: string, target: string | null) =>
    sentenceOf({ type: 'tool', name, target })?.sentence

test('only a refusal the run ended on means the way in no longer works', async () => {
    const wentWell = fixture('claude-stream.jsonl')
    const claude = async (stdout: string, code = 1) =>
        done(await events(claudeEngine(fakeCtx(replay(stdout, { code })))))
    expect((await claude(fixture('claude-refused.jsonl'))).failure).toBe(
        'signed-out',
    )
    const retried =
        '{"type":"system","subtype":"api_retry","error":"authentication_failed"}\n'
    const gotOver = await claude(retried + wentWell, 0)
    expect(gotOver.failure).toBeUndefined()
    expect(gotOver.ok).toBe(
        done(await events(claudeEngine(fakeCtx(replay(wentWell))))).ok,
    )

    const codex = async (last: string, stderr = '') =>
        done(
            await events(
                codexEngine(
                    fakeCtx(
                        replay(
                            last.startsWith('{') ? last : (
                                JSON.stringify({
                                    type: 'turn.failed',
                                    error: { message: last },
                                })
                            ),
                            { code: 1, stderr },
                        ),
                    ),
                ),
            ),
        ).failure
    expect(await codex(fixture('codex-refused.jsonl'))).toBe('signed-out')
    for (const refusal of [
        'Your access token could not be refreshed because your refresh token was revoked. Please log out and sign in again.',
        'Quota exceeded. Check your plan and billing details.',
        'To use Codex with your ChatGPT plan, upgrade to Plus: https://chatgpt.com/explore/plus.',
    ])
        expect(await codex(refusal)).toBe('signed-out')
    for (const passing of [
        'stream disconnected before completion: error sending request',
        'You’ve hit your usage limit. Upgrade to Pro or try again in 3 days.',
        'unexpected status 503 Service Unavailable',
        'exceeded retry limit, last status: 429 Too Many Requests',
    ])
        expect(
            await codex(passing, 'ERROR unexpected status 401 Unauthorized'),
        ).toBeUndefined()
})

test('every tool is said in a few plain words from what it touches', () => {
    expect(saidOf('Read', 'src/routes/login/+page.svelte')).toBe(
        'Reading the sign-in page',
    )
    expect(saidOf('mcp__hands__run', 'bun test tests/cart.test.ts')).toBe(
        'Checking that the app still works',
    )
    expect(saidOf('Read', 'test.sh')).toBe('Reading the checks')
    expect(saidOf('run', 'npm ci')).toBe('Installing what the app needs')
    expect(saidOf('mcp__hands__read', 'src/shoppingCart.ts')).toBe(
        'Reading the shopping cart part',
    )
    expect(saidOf('edit', 'package.json')).toBe(
        'Changing the list of building blocks',
    )
    expect(saidOf('Edit', '.github/workflows/merge.ts')).toBe(
        'Working on the app',
    )
    const words = [
        saidOf('Write', 'a/very_long_file_name_with_many_many_parts_in_it.py'),
        saidOf('run', 'cat src/api/users.ts'),
    ].map((sentence) => sentence?.split(' ').length ?? 99)
    expect(Math.max(...words)).toBeLessThanOrEqual(12)
})

test('a burst of events gives the page the first and the latest one', () => {
    const db = openDb(':memory:')
    const ctx = fakeCtx()
    const live = narrator({ db, ctx }, { appId: 'a', changeId: null, runId: 1 })
    live.hear({ type: 'say', text: 'secret thoughts' })
    for (const target of ['a.ts', 'b.ts', 'c.ts'])
        live.hear({ type: 'tool', name: 'Read', target })
    live.close()
    expect(runEventsAfter(db, 0).map((event) => event.sentence)).toEqual([
        'Thinking it through',
        'Reading the c part',
    ])
})

const spent = (db: ReturnType<typeof openDb>, usd: number) =>
    db
        .query(
            `INSERT INTO agent_runs (purpose, engine, model, started_at, cost_usd)
             VALUES ('fix', 'claude', 'haiku', ?, ?)`,
        )
        .run(new Date(2026, 0, 2, 9).toISOString(), usd)

test('a replayed event at the share the user allows stops new work until the reset', async () => {
    const db = openDb(':memory:')
    const now = new Date('2026-01-02T10:00:00Z')
    const limits: EngineEvent[] = []
    for await (const event of claudeEngine(
        fakeCtx(replay(fixture('claude-stream.jsonl'))),
    ).run(request()))
        if (event.type === 'limit') limits.push(event)
    const [seen] = limits
    if (seen?.type !== 'limit' || !seen.window)
        throw new Error('no limit event')
    const resetsAt = '2026-01-05T00:00:00.000Z'
    const at = (usedPercent: number) =>
        recordAllowance(db, {
            engine: 'claude',
            span: 'week',
            usedPercent,
            spentUsd: null,
            resetsAt,
            readAt: now.toISOString(),
        })
    at(59)
    expect(aiStop(db, now)).toBeNull()
    at(60)
    expect(aiStop(db, now)).toEqual({ reason: 'share', until: resetsAt })
    noteActive(db, { engine: 'codex', billing: 'plan', dailyUsd: 5 })
    expect(aiStop(db, now)).toBeNull()
})

test('a key stops at its amount in dollars for the day', () => {
    const db = openDb(':memory:')
    const now = new Date(2026, 0, 2, 10)
    noteActive(db, { engine: 'claude', billing: 'key', dailyUsd: 1 })
    spent(db, 0.99)
    expect(aiStop(db, now)).toBeNull()
    spent(db, 0.01)
    expect(aiStop(db, now)).toEqual({
        reason: 'daily',
        until: new Date(2026, 0, 3).toISOString(),
    })
})

test('choosing the other AI applies its own allowance at once', async () => {
    const db = openDb(':memory:')
    const ctx = fakeCtx({ now: '2026-01-02T10:00:00Z' })
    noteActive(db, { engine: 'codex', billing: 'plan', dailyUsd: 5 })
    recordAllowance(db, {
        engine: 'claude',
        span: 'week',
        usedPercent: 80,
        spentUsd: null,
        resetsAt: '2026-01-05T00:00:00.000Z',
        readAt: ctx.now().toISOString(),
    })
    expect(aiStop(db, ctx.now())).toBeNull()
    const env = { db, ctx, home: '/h', configDir: '/c', version: '1' }
    await pickEngine({ ...env, engine: stubEngine() }, { engine: 'claude' })
    expect(aiStop(db, ctx.now())?.reason).toBe('share')
})

test('an app’s share of the week is counted on the chosen AI’s week', () => {
    const db = openDb(':memory:')
    const now = new Date('2026-01-10T12:00:00Z')
    for (const [engine, resetsAt] of [
        ['codex', '2026-01-11T00:00:00.000Z'],
        ['claude', '2026-01-17T00:00:00.000Z'],
    ] as const)
        recordAllowance(db, {
            engine,
            span: 'week',
            usedPercent: 10,
            spentUsd: null,
            resetsAt,
            readAt: now.toISOString(),
        })
    db.query(
        `INSERT INTO apps (id, name, path, default_branch, added_at)
         VALUES ('a', 'a', '/a', 'main', ?)`,
    ).run(now.toISOString())
    db.query(
        `INSERT INTO agent_runs (app_id, purpose, engine, model, started_at, week_share)
         VALUES ('a', 'review', 'codex', 'm', '2026-01-05T00:00:00.000Z', 70)`,
    ).run()
    noteActive(db, { engine: 'codex', billing: 'plan', dailyUsd: 5 })
    expect(overShare(db, 'a', now)).toBe(true)
    noteActive(db, { engine: 'claude', billing: 'plan', dailyUsd: 5 })
    expect(overShare(db, 'a', now)).toBe(false)
})

const jsonLines = (...all: object[]): string =>
    all.map((line) => JSON.stringify(line)).join('\n')

test('both engines report how a command of our own tool ended', async () => {
    const answer = '1 test failed\n[exit code 1]'
    const claude = jsonLines(
        {
            type: 'assistant',
            message: {
                content: [
                    {
                        type: 'tool_use',
                        id: 'a',
                        name: 'mcp__maintain__run',
                        input: { command: 'npm test' },
                    },
                ],
            },
        },
        {
            type: 'user',
            message: {
                content: [
                    {
                        type: 'tool_result',
                        tool_use_id: 'a',
                        content: [{ type: 'text', text: answer }],
                    },
                ],
            },
        },
    )
    const codex = jsonLines({
        type: 'item.completed',
        item: {
            type: 'mcp_tool_call',
            server: 'maintain',
            tool: 'run',
            arguments: { command: 'npm test' },
            result: { content: [{ type: 'text', text: answer }] },
        },
    })
    for (const engine of [
        claudeEngine(fakeCtx(replay(claude))),
        codexEngine(fakeCtx(replay(codex))),
    ]) {
        const seen: EngineEvent[] = []
        for await (const event of engine.run(request())) seen.push(event)
        const ran = seen.filter((event) => event.type === 'command')
        expect(ran).toEqual([
            { type: 'command', command: 'npm test', exitCode: 1 },
        ])
        expect(sentenceOf(ran[0]!)?.sentence).toBe('The checks found a problem')
    }
})
