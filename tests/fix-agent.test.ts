import { afterEach, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { listAttempts } from '../src/core/attempts.ts'
import { getFinding } from '../src/core/finding.ts'
import { getMeta } from '../src/core/meta.ts'
import { attemptFix, processQueue } from '../src/fix/index.ts'
import {
    type World,
    VERSION_RECIPE,
    branches,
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

async function setup(
    options: Parameters<typeof makeWorld>[0] = {},
): Promise<World> {
    world = await makeWorld({
        detectors: [staleVersion(VERSION_RECIPE, 'agent'), noLicense],
        ...options,
    })
    await world.scanAll()
    return world
}

const FIX = 'cp latest.txt VERSION'
const AGENT_MERGES = {
    config: '[verify]\ncommand = "sh test.sh"\n',
    globalConfig: '[policy]\nagentAutoMerge = true\n',
}

test('an agent fix is checked by the same gates and merged', async () => {
    const w = await setup(AGENT_MERGES)
    w.stub.mode('success', FIX)
    const id = w.findingId()
    const result = await attemptFix(w.env, id)
    expect(result.status).toBe('merged')
    const attempt = listAttempts(w.db, id)[0]
    expect(attempt?.how).toBe('agent')
    expect(attempt?.costUsd).toBeGreaterThan(0)
    expect(attempt?.agentSession).toBeTruthy()
    expect(proofNames(w.db, id).map((p) => p.name)).toContain('agent')
    const args = readFileSync(join(w.stub.dir, 'last-args'), 'utf8')
    expect(args).toContain('--permission-mode dontAsk')
    expect(args).toContain('--safe-mode')
    expect(args).toContain('--max-budget-usd 2')
    expect(args).toContain('--tools Read,Edit,Write,Glob,Grep')
    expect(args).toContain('Read(./**)')
    expect(args).toContain('--disallowedTools Bash WebFetch')
    expect(args).not.toContain('Bash(')
    expect(args).toContain('Edit(./.git/**)')
    expect(args).toContain('Write(./**/.git/**)')
    expect(w.repo.git('show', 'main:VERSION')).toBe('1.0.1')
})

test('an agent that claims fixed on a broken tree is refused by the gates', async () => {
    const w = await setup()
    w.stub.mode('success', 'find VERSION -delete')
    const before = snapshot(w.repo.path)
    const id = w.findingId()
    const result = await attemptFix(w.env, id)
    expect(result.status).toBe('failed_gate')
    const red = proofNames(w.db, id).filter((p) => !p.ok)
    expect(red.map((p) => p.name)).toContain('gate:proof')
    expect(snapshot(w.repo.path)).toBe(before)
    expect(branches(join(w.home.path, 'state/work', w.app.id))).toEqual([])
})

test('an agent edit outside the allowed paths is refused', async () => {
    const w = await setup()
    w.stub.mode(
        'success',
        `${FIX}; mkdir -p .github/workflows; echo x > .github/workflows/ci.yml; echo x > .env`,
    )
    const id = w.findingId()
    expect((await attemptFix(w.env, id)).status).toBe('failed_gate')
    const paths = proofNames(w.db, id).find((p) => p.name === 'gate:paths')
    expect(paths?.ok).toBe(false)
})

test('an agent that changes nothing is a failed attempt', async () => {
    const w = await setup()
    w.stub.mode('success', '')
    const id = w.findingId()
    expect((await attemptFix(w.env, id)).status).toBe('failed_gate')
})

for (const [mode, status, state] of [
    ['cannot_fix', 'agent_failed', 'open'],
    ['needs_human_denied', 'needs_you', 'needs_you'],
    ['invalid', 'agent_failed', 'open'],
] as const) {
    test(`an agent answering ${mode} leaves the tree and the app untouched`, async () => {
        const w = await setup()
        w.stub.mode(mode, FIX)
        const before = snapshot(w.repo.path)
        const id = w.findingId()
        const result = await attemptFix(w.env, id)
        expect(result.status).toBe(status)
        expect(getFinding(w.db, id)?.state).toBe(state)
        expect(snapshot(w.repo.path)).toBe(before)
        expect(branches(join(w.home.path, 'state/work', w.app.id))).toEqual([])
    })
}

test('a usage limit parks the queue without counting an attempt', async () => {
    const w = await setup(AGENT_MERGES)
    w.stub.mode('limit')
    const id = w.findingId()
    const result = await attemptFix(w.env, id)
    expect(result.status).toBe('parked')
    expect(getFinding(w.db, id)?.attempts).toBe(0)
    expect(getFinding(w.db, id)?.state).toBe('open')
    expect(getMeta(w.db, 'fix_parked_until')).toBeTruthy()
    const queue = await processQueue(w.ctx, w.env)
    expect(queue.attempts.map((a) => a.status)).toEqual(['skipped'])
    expect(queue.attempts[0]?.reason).toContain('parked')
    expect(queue.parkedUntil).toBeTruthy()
    w.stub.mode('success', FIX)
    w.clock.at = new Date(w.clock.at.getTime() + 48 * 3_600_000)
    expect((await processQueue(w.ctx, w.env)).attempts[0]?.status).toBe(
        'merged',
    )
})

test('an agent that hangs is killed at the timeout and the attempt fails', async () => {
    const w = await setup()
    w.env.agentTimeoutMs = 300
    w.stub.mode('timeout')
    const id = w.findingId()
    const started = Date.now()
    const result = await attemptFix(w.env, id)
    expect(Date.now() - started).toBeLessThan(20_000)
    expect(result.status).toBe('agent_failed')
    expect(result.reason).toContain('did not finish')
    expect(getFinding(w.db, id)?.state).toBe('open')
})

test('the daily agent budget stops an agent fix before a process starts', async () => {
    const w = await setup({
        config: '[verify]\ncommand = "sh test.sh"\n[fix]\ndailyBudgetUsd = 0\n',
    })
    w.stub.mode('success', FIX)
    const result = await attemptFix(w.env, w.findingId())
    expect(result.status).toBe('skipped')
    expect(result.reason).toContain('budget')
    expect(() => readFileSync(join(w.stub.dir, 'last-args'))).toThrow()
})

test('a failing recipe proof gets one agent repair step before the gates', async () => {
    const broken = {
        commands: [['sh', '-c', 'find VERSION -delete']],
        allowedPaths: ['VERSION'],
    }
    world = await makeWorld({
        detectors: [staleVersion(broken), noLicense],
        ...AGENT_MERGES,
    })
    const w = world
    await w.scanAll()
    w.stub.mode('success', FIX)
    const id = w.findingId()
    const result = await attemptFix(w.env, id)
    expect(result.status).toBe('merged')
    const names = proofNames(w.db, id).map((p) => p.name)
    expect(names).toContain('agent')
    expect(listAttempts(w.db, id)[0]?.how).toBe('recipe')
})
