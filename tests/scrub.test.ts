import { planOf } from '../src/fix/hands.ts'
import { rememberSecret } from '../src/core/scrub.ts'
import { expect, test } from 'bun:test'
import { chmodSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { claudeEngine } from '../src/agent/claude.ts'
import { codexEngine } from '../src/agent/codex.ts'
import { runRecorded } from '../src/agent/record.ts'
import { realCtx } from '../src/core/ctx.ts'
import { type Db, openHome } from '../src/core/db.ts'
import { gateSecrets } from '../src/fix/gates.ts'
import { makeHome } from './kit.ts'

const KEY = 'sk-ant-TESTfake000'

const SCHEMA = { type: 'object', properties: {} } as const

function registerApp(db: Db, id: string, path: string): void {
    db.query(
        `INSERT INTO apps (id, name, path, default_branch, stacks, tier, added_at)
         VALUES (?, ?, ?, 'main', '[]', 'side', ?)`,
    ).run(id, id, path, new Date().toISOString())
}

function echoing(home: string): string {
    const bin = join(home, 'claude')
    const lines = [
        {
            type: 'assistant',
            message: {
                content: [
                    {
                        type: 'tool_use',
                        name: 'Read',
                        input: { file_path: `src/${KEY}.ts` },
                    },
                ],
            },
        },
        {
            type: 'result',
            subtype: 'error',
            is_error: true,
            result: `refused the key ${KEY}`,
        },
    ]
    writeFileSync(
        bin,
        `#!/bin/sh\ncat >/dev/null\n${lines.map((line) => `echo '${JSON.stringify(line)}'`).join('\n')}\necho "bad key $ANTHROPIC_API_KEY" >&2\nexit 1\n`,
    )
    chmodSync(bin, 0o755)
    return bin
}

test('a key an engine prints reaches no file, row or sentence', async () => {
    const home = makeHome().path
    const db = openHome(home)
    registerApp(db, 'TEST-keys', home)
    const engine = claudeEngine(realCtx(), {
        bin: echoing(home),
        secrets: { apiKey: KEY },
    })
    const run = await runRecorded(
        { db, ctx: realCtx(), home, engine, configDir: home, detectors: [] },
        { appId: 'TEST-keys', changeId: null, purpose: 'fix' },
        {
            cwd: home,
            prompt: 'x',
            schema: SCHEMA,
            access: 'read',
            model: 'haiku',
            budgetUsd: 1,
            timeoutMs: 20_000,
            network: false,
        },
    )
    const rows = JSON.stringify([
        run,
        db.query('SELECT * FROM agent_runs').all(),
        db.query('SELECT * FROM run_events').all(),
        db.query('SELECT * FROM events').all(),
    ])
    expect(rows).not.toContain('TESTfake000')
    expect(rows).toContain('***')
    const raw = db
        .query<{ raw: string }, []>('SELECT raw_path AS raw FROM agent_runs')
        .get()!.raw
    expect(readFileSync(raw, 'utf8')).not.toContain('TESTfake000')
})

test('a key codex prints on the way out is removed before it is cut', async () => {
    const home = makeHome().path
    const bin = join(home, 'codex')
    writeFileSync(
        bin,
        `#!/bin/sh\ncat >/dev/null\nprintf '%0290d %s' 0 "$CODEX_API_KEY" >&2\nexit 1\n`,
    )
    chmodSync(bin, 0o755)
    const seen: string[] = []
    const engine = codexEngine(realCtx(), {
        bin,
        secrets: { apiKey: KEY },
    })
    for await (const event of engine.run({
        cwd: home,
        prompt: 'x',
        schema: SCHEMA,
        access: 'read',
        model: 'haiku',
        budgetUsd: 1,
        timeoutMs: 20_000,
        network: false,
        onRaw: (line) => seen.push(line),
    }))
        seen.push(JSON.stringify(event))
    expect(seen.join()).not.toContain('sk-ant')
})

test('a change that writes a given key into the app is refused', () => {
    claudeEngine(realCtx(), { secrets: { apiKey: KEY } })
    const proof = gateSecrets({
        addedLines: [{ path: 'a.ts', text: `const k = '${KEY}'` }],
    } as Parameters<typeof gateSecrets>[0])
    expect(proof.ok).toBe(false)
})

test('a plan sentence never carries a key given to the program', () => {
    rememberSecret('plain words kept secret')
    expect(planOf('Show plain words kept secret on the page')).not.toContain(
        'plain words kept secret',
    )
})
