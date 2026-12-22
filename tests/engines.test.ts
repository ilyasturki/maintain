import { expect, test } from 'bun:test'
import {
    chmodSync,
    mkdtempSync,
    readFileSync,
    rmSync,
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
} from '../src/agent/codex.ts'
import {
    claudeSecrets,
    codexSecrets,
    holdSecrets,
} from '../src/agent/credentials.ts'
import type { Engine, EngineEvent, RunRequest } from '../src/agent/engine.ts'
import {
    chooseEngine,
    chosenId,
    engineNamed,
    noteOutcome,
} from '../src/agent/select.ts'
import { openDb } from '../src/core/db.ts'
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

const AI_ENV = (files: Record<string, string> = {}) => {
    const db = openDb(':memory:')
    const ctx = fakeCtx({
        files,
        exec: {
            'claude --version': { stdout: '2.1.0' },
            'claude auth status': {
                code: 1,
                stdout: '{"loggedIn":false}',
            },
            'codex --version': { stdout: 'codex-cli 1' },
            'codex app-server': { code: 1 },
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
    holdSecrets(env)
    expect(env).toEqual({ PATH: '/bin' } as typeof env)
    expect((await codexSecrets(DEFAULT_AI)).secrets).toEqual({
        apiKey: 'TEST-c',
    })
})

test('a claude that drops the plan sign-in is said in plain words until it changes', async () => {
    let version = '9.0.0'
    const env = AI_ENV()
    const engine: Engine = {
        ...claudeEngine(env.ctx),
        status: async () => ({
            engine: 'claude',
            installed: true,
            version,
            signedIn: true,
            account: null,
            plan: 'max',
            billing: 'plan',
            models: [],
            expiresAt: null,
            problem: null,
        }),
    }
    const ctx = fakeCtx({
        exec: {
            'claude --version': () => ({ stdout: version }),
            'claude auth status': {
                stdout: '{"loggedIn":true,"authMethod":"claude.ai","subscriptionType":"max"}',
            },
        },
    })
    await noteOutcome(env.db, engine, { ok: false, failure: 'signed-out' })
    const named = await engineNamed({ ...env, ctx }, 'claude')
    const before = await named.status()
    expect(before.signedIn).toBe(false)
    expect(before.problem?.sentence).toContain('no longer works on your plan')
    version = '9.0.1'
    expect((await named.status()).signedIn).toBe(true)
})
