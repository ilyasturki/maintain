import { expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runAgent } from '../src/agent/run.ts'
import { FIX_SCHEMA } from '../src/agent/schema.ts'
import { type Ctx, type ExecResult, fakeCtx } from '../src/core/ctx.ts'
import { openDb } from '../src/core/db.ts'
import { setMeta } from '../src/core/meta.ts'
import { runDoctor } from '../src/daemon/doctor.ts'
import { GhError, gh } from '../src/detectors/ci/gh.ts'
import { run } from '../src/detectors/security/common.ts'
import { sandboxAvailable } from '../src/fix/sandbox.ts'
import { runProof } from '../src/fix/proof.ts'
import { couldNotRunLines } from '../src/cli/format.ts'
import { plainReason } from '../src/notify/text.ts'

const gone = (cmd: string): ExecResult => ({
    code: 127,
    stdout: '',
    stderr: `Executable not found in $PATH: "${cmd}"`,
    timedOut: false,
    missing: cmd,
})

const withoutTools = (): Ctx => ({
    ...fakeCtx(),
    exec: async (cmd) => gone(cmd),
})

test('a gh that is not installed is a failed detector run naming it', async () => {
    await expect(gh(withoutTools(), ['api', 'x'])).rejects.toThrow(GhError)
    await expect(gh(withoutTools(), ['api', 'x'])).rejects.toThrow(
        'gh is not installed',
    )
})

test('a scanner that is not installed fails the run and says so in plain words', async () => {
    const error = await run(withoutTools(), 'osv-scanner', [], '/r').catch(
        (e: Error) => e,
    )
    expect((error as Error).message).toContain('osv-scanner could not run')
    expect(plainReason((error as Error).message)).toBe(
        'osv-scanner is not installed',
    )
})

test('a missing claude is a failed agent run, not a crash', async () => {
    const result = await runAgent(withoutTools(), {
        cwd: '/r',
        prompt: 'p',
        schema: FIX_SCHEMA,
        budgetUsd: 1,
        timeoutMs: 1000,
        allowedTools: [],
        model: 'sonnet',
    })
    expect(result).toMatchObject({
        ok: false,
        error: 'claude is not installed',
    })
})

test('a proof command that is not installed fails the proof with the tool named', async () => {
    const proof = await runProof(
        withoutTools(),
        {
            argv: ['bun', 'run', 'check'],
            strength: 'strong',
            source: 'detected',
        },
        '/r',
        1000,
    )
    expect(proof.ok).toBe(false)
    expect(proof.output).toContain('"bun"')
})

test('without bubblewrap the sandbox is simply unavailable', async () => {
    expect(await sandboxAvailable(withoutTools())).toBe(false)
})

test('doctor reports every missing tool instead of failing', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'maintain-missing-'))
    const db = openDb(join(dir, 'm.db'))
    try {
        setMeta(db, 'last_tick', new Date().toISOString())
        const result = await runDoctor({
            db,
            ctx: withoutTools(),
            home: dir,
            env: {},
            diskFreeBytes: () => 2 ** 40,
        })
        for (const id of [
            'git',
            'gh',
            'nix',
            'osv-scanner',
            'gitleaks',
            'claude',
        ])
            expect(result.checks.find((c) => c.id === id)).toMatchObject({
                ok: false,
                detail: 'not found on PATH',
            })
    } finally {
        db.close()
        rmSync(dir, { recursive: true, force: true })
    }
})

test('a GitHub 404 is one plain line per app, with no url, and the detail kept below it', async () => {
    const ctx: Ctx = {
        ...fakeCtx(),
        exec: async () => ({
            code: 1,
            stdout: '',
            stderr: 'gh: Not Found (HTTP 404)',
            timedOut: false,
        }),
    }
    const error = (await gh(ctx, [
        'api',
        'repos/acme/shop/actions/runs?branch=main&per_page=100',
    ]).catch((e: Error) => e)) as Error
    const runs = ['ci/red', 'ci/not-running', 'hygiene/no-license'].flatMap(
        (detector) =>
            ['shop', 'blog'].map((appId) => ({
                ok: false,
                error: error.message,
                detector,
                appId,
            })),
    )
    expect(couldNotRunLines(runs)).toEqual([
        'shop: GitHub does not answer for its remote (not found or no access): CI and pull request checks skipped',
        'blog: GitHub does not answer for its remote (not found or no access): CI and pull request checks skipped',
    ])
    expect(error.message).toContain('HTTP 404')
})
