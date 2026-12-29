import { afterEach, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { agentArgs, agentEnv, parseReset } from '../src/agent/claude.ts'
import { fixPrompt } from '../src/agent/prompt.ts'
import { runAgent } from '../src/agent/run.ts'
import { FIX_SCHEMA, validate } from '../src/agent/schema.ts'
import { fakeCtx, realCtx } from '../src/core/ctx.ts'
import { DEFAULT_FIX_LIMITS } from '../src/core/policy.ts'
import { commitMessage } from '../src/fix/body.ts'
import { branchFor } from '../src/fix/clone.ts'
import { matchesAutoMerge } from '../src/fix/eligibility.ts'
import { refusal } from '../src/fix/deliver.ts'
import { ENDINGS } from '../src/fix/endings.ts'
import type { FixEnv } from '../src/fix/env.ts'
import {
    gatePaths,
    gateSize,
    gateSecrets,
    gateTests,
    type Diff,
    pathPolicyFor,
} from '../src/fix/gates.ts'
import { acquireLock } from '../src/fix/lock.ts'
import {
    countWarnings,
    detectProof,
    missingIn,
    parseCounts,
} from '../src/fix/proof.ts'
import { gateRules } from '../src/fix/rules.ts'
import { installDependencies } from '../src/fix/install.ts'
import { attemptFix } from '../src/fix/index.ts'
import {
    TransitionError,
    getFinding,
    transition,
    type Finding,
} from '../src/core/finding.ts'
import { seedDb } from './seed.ts'
import { openDb } from '../src/core/db.ts'
import { type World, fakeSecret, makeWorld } from './fixkit.ts'

const cleanups: (() => void)[] = []
afterEach(() => {
    for (const run of cleanups.splice(0)) run()
})

function temp(files: Record<string, string> = {}): string {
    const dir = mkdtempSync(join(tmpdir(), 'maintain-unit-'))
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
    for (const [file, content] of Object.entries(files)) {
        mkdirSync(join(dir, file, '..'), { recursive: true })
        writeFileSync(join(dir, file), content)
    }
    return dir
}

function stub(script: string): string {
    const dir = temp({ claude: `#!/bin/sh\n${script}\n` })
    Bun.spawnSync(['chmod', '+x', join(dir, 'claude')])
    return join(dir, 'claude')
}

const request = (bin: string, timeoutMs = 10_000) => ({
    cwd: tmpdir(),
    prompt: 'p',
    schema: FIX_SCHEMA,
    budgetUsd: 0.5,
    timeoutMs,
    access: 'read' as const,
    model: 'sonnet',
    bin,
})

const fixture = (name: string): string =>
    join(import.meta.dirname, 'fixtures/agent', name)

test('runAgent returns the validated structured answer of a real run', async () => {
    const result = await runAgent(
        realCtx({ quiet: true }),
        request(stub(`cat ${fixture('success.jsonl')}`)),
    )
    expect(result.ok).toBe(true)
    expect(result.structured).toMatchObject({ status: 'fixed' })
    expect(result.costUsd).toBeGreaterThan(0)
    expect(result.sessionId).toBeTruthy()
    expect(result.limited).toBe(false)
})

test('runAgent reports a real cannot_fix answer and keeps the denials of a denied run', async () => {
    const ctx = realCtx({ quiet: true })
    const cannot = await runAgent(
        ctx,
        request(stub(`cat ${fixture('cannot_fix.jsonl')}`)),
    )
    expect(cannot.structured).toMatchObject({ status: 'cannot_fix' })
    const denied = await runAgent(
        ctx,
        request(stub(`cat ${fixture('needs_human_denied.jsonl')}`)),
    )
    expect(denied.permissionDenials.length).toBeGreaterThan(0)
})

test('runAgent turns a usage limit into limited, with the reset time', async () => {
    const result = await runAgent(
        realCtx({ quiet: true }),
        request(stub(`cat ${fixture('limited.jsonl')}; exit 1`)),
    )
    expect(result.ok).toBe(false)
    expect(result.limited).toBe(true)
    expect(result.limitResetAt).toBeTruthy()
})

test('runAgent refuses an answer without structured output and non json output', async () => {
    const ctx = realCtx({ quiet: true })
    const invalid = await runAgent(
        ctx,
        request(stub(`cat ${fixture('invalid.jsonl')}`)),
    )
    expect(invalid.ok).toBe(false)
    expect(invalid.error).toBeTruthy()
    const text = await runAgent(ctx, request(stub('echo not json')))
    expect(text.ok).toBe(false)
    expect(text.error).toContain('no answer')
})

test(
    'runAgent kills the whole process group on timeout',
    { timeout: 20_000 },
    async () => {
        const marker = join(temp(), 'child-alive')
        const bin = stub(`(sleep 3; echo alive > ${marker}) &\nsleep 30`)
        const started = Date.now()
        const result = await runAgent(realCtx({ quiet: true }), {
            ...request(bin, 300),
            graceMs: 500,
        })
        expect(result.ok).toBe(false)
        expect(Date.now() - started).toBeLessThan(15_000)
        await Bun.sleep(3500)
        expect(await Bun.file(marker).exists()).toBe(false)
    },
)

test('the agent environment is an allow list and the flags are the settled ones', () => {
    const env = agentEnv({
        PATH: '/bin',
        HOME: '/h',
        GITHUB_TOKEN: 'x',
        ANTHROPIC_API_KEY: 'y',
        CLAUDE_CONFIG_DIR: '/c',
    })
    expect(Object.keys(env).toSorted()).toEqual([
        'CI',
        'CLAUDE_CONFIG_DIR',
        'HOME',
        'PATH',
    ])
    const args = agentArgs(request('claude'))
    expect(args).toContain('--safe-mode')
    expect(args).toContain('--no-session-persistence')
    expect(
        args.slice(
            args.indexOf('--permission-mode'),
            args.indexOf('--permission-mode') + 2,
        ),
    ).toEqual(['--permission-mode', 'dontAsk'])
    expect(
        agentArgs({ ...request('claude'), access: 'edit', resume: 'abc' }),
    ).not.toContain('--no-session-persistence')
})

const touched = async (rule: string) => {
    const broken = await gateRules(
        {} as FixEnv,
        '',
        '',
        { changes: [{ path: 'src/app.ts', status: 'M' }] } as Diff,
        [rule],
    )
    return broken?.how ?? null
}

test('a repair of the online checks is not forbidden the workflow it is given', () => {
    const prompt = fixPrompt({
        finding: finding({
            watcher: 'ci',
            detector: 'ci',
            appId: 'TEST-app',
            kind: 'failing',
            title: 'Checks fail',
            detail: 'The checks fail.',
        }),
        paths: ['.github/workflows/*.{yml,yaml}'],
        shell: true,
    })
    expect(prompt).not.toContain('Never touch workflow files')
    expect(prompt).toContain('unless the paths above include workflows')
})

test('a rule blocks only the change it forbids', async () => {
    expect(await touched('Never touch src/')).toBe('It changes app.ts.')
    expect(await touched('No one should ever touch src/')).not.toBeNull()
    expect(await touched('No edit to src/app.ts')).not.toBeNull()
    expect(
        await touched("Don't delete or ever modify src/app.ts"),
    ).not.toBeNull()
    expect(await touched('Never remove src/app.ts')).toBeNull()
    expect(await touched('Do not add comments when you edit src/')).toBeNull()
    expect(
        await touched('Keep it short, no jargon when you edit src/'),
    ).toBeNull()
    expect(await touched('Never touch the src folder')).not.toBeNull()
})

test('a rule that says more than a plain ban on a file is left to the reading', async () => {
    for (const rule of [
        'Never change the opening hours in src/app.ts',
        'You can edit src/app.ts but never touch server.js',
        'Never touch src/app.ts. You may for a security problem.',
        'Never touch src/app.ts unless I ask',
        'Never move files to src/',
        'Never rename src/app.ts',
    ])
        expect(await touched(rule)).toBeNull()
})

const said = (code: number) =>
    refusal(
        `fatal: unable to access 'https://host/a.git/': The requested URL returned error: ${code}`,
    )

test('a refused permission is not told as a silent host', () => {
    expect(said(403)).toBe(ENDINGS.refused)
    expect(said(502)).toBe(ENDINGS.notSent)
})

test('parseReset reads an epoch and a clock time', () => {
    const now = new Date(2026, 5, 1, 10, 0, 0)
    expect(parseReset('limit|1790000000', now)).toBe(
        new Date(1790000000 * 1000).toISOString(),
    )
    const at = new Date(parseReset('resets 11pm (Europe/Paris)', now) as string)
    expect(at.getHours()).toBe(23)
    expect(at.getTime()).toBeGreaterThan(now.getTime())
    expect(parseReset('nothing here', now)).toBeNull()
})

test('the schema validator accepts a verdict and names the broken field', () => {
    const ok = {
        status: 'fixed',
        summary: 's',
        filesChanged: [],
        commandsRun: [],
    }
    expect(validate(FIX_SCHEMA, ok)).toBeNull()
    expect(validate(FIX_SCHEMA, { ...ok, status: 'maybe' })).toContain('status')
    expect(validate(FIX_SCHEMA, { ...ok, filesChanged: [1] })).toContain(
        'filesChanged',
    )
    expect(validate(FIX_SCHEMA, { status: 'fixed' })).toContain('summary')
})

test('the proof counts read bun, cargo, jest and pytest output', () => {
    expect(parseCounts(' 12 pass\n 0 fail\n')).toBe(12)
    expect(
        parseCounts(
            'test result: ok. 7 passed; 0 failed\ntest result: ok. 3 passed; 0 failed',
        ),
    ).toBe(10)
    expect(parseCounts('Tests:       2 failed, 8 passed, 10 total')).toBe(8)
    expect(parseCounts('===== 5 passed in 0.1s =====')).toBe(5)
    expect(parseCounts('nothing')).toBeNull()
    expect(countWarnings('warning: x\nfine\nWARN y')).toBe(2)
})

test('the proof command is read from config or detected by stack, with its strength', async () => {
    const ctx = realCtx({ quiet: true })
    expect(await detectProof(ctx, temp(), ['make', 'ci'])).toMatchObject({
        argv: ['make', 'ci'],
        strength: 'strong',
        source: 'config',
    })
    expect(await detectProof(ctx, temp())).toMatchObject({ strength: 'none' })
    const bun = temp({
        'package.json': JSON.stringify({ scripts: { check: 'oxlint' } }),
        'bun.lock': '',
    })
    expect(await detectProof(ctx, bun)).toMatchObject({
        argv: ['bun', 'run', 'check'],
        strength: 'weak',
    })
    const tested = temp({
        'package.json': '{}',
        'bun.lock': '',
        'src/a.test.ts': '',
    })
    expect(await detectProof(ctx, tested)).toMatchObject({
        argv: ['bun', 'test'],
        strength: 'strong',
    })
    expect(
        await detectProof(ctx, temp({ 'go.mod': 'module x', 'a_test.go': '' })),
    ).toMatchObject({ argv: ['go', 'test', './...'], strength: 'strong' })
    expect(
        await detectProof(ctx, temp({ 'go.mod': 'module x' })),
    ).toMatchObject({ strength: 'weak' })
    expect(
        await detectProof(ctx, temp({ 'Cargo.toml': '', 'tests/a.rs': '' })),
    ).toMatchObject({ argv: ['cargo', 'test'] })
    expect(
        await detectProof(
            ctx,
            temp({ 'pyproject.toml': '', 'tests/test_a.py': '' }),
        ),
    ).toMatchObject({ argv: ['sh', '-c', expect.stringContaining('pytest')] })
    expect(
        await detectProof(ctx, temp({ 'flake.nix': '{ checks = {}; }' })),
    ).toMatchObject({ argv: ['nix', 'flake', 'check'], strength: 'strong' })
    expect(await detectProof(ctx, temp({ 'flake.nix': '{ }' }))).toMatchObject({
        strength: 'weak',
    })
})

test('a flake input update is proven by flake check, else by building the default package, else it says it is weak and why', async () => {
    const ctx = realCtx()
    const withTests = {
        'package.json': '{"scripts":{"test":"bun test"}}',
        'bun.lock': '',
    }
    expect(
        await detectProof(
            ctx,
            temp({ ...withTests, 'flake.nix': '{ checks.x = 1; }' }),
            undefined,
            [],
            'nix',
        ),
    ).toMatchObject({
        argv: ['nix', 'flake', 'check'],
        strength: 'strong',
        note: 'the flake defines checks',
    })
    expect(
        await detectProof(
            ctx,
            temp({
                ...withTests,
                'flake.nix': '{ packages.x86_64-linux.default = 1; }',
            }),
            undefined,
            [],
            'nix',
        ),
    ).toMatchObject({
        argv: ['nix', 'build', '--no-link', '.#default'],
        strength: 'strong',
    })
    const bare = await detectProof(
        ctx,
        temp({ ...withTests, 'flake.nix': '{ outputs = 1; }' }),
        undefined,
        [],
        'nix',
    )
    expect(bare).toMatchObject({
        argv: ['nix', 'flake', 'check'],
        strength: 'weak',
    })
    expect(bare.note).toContain('neither checks nor a default package')
    expect(
        await detectProof(
            ctx,
            temp({ ...withTests, 'flake.nix': '{ packages.x = 1; }' }),
        ),
    ).toMatchObject({ argv: ['bun', 'run', 'test'] })
})

test('the lock is exclusive and released', () => {
    const path = join(temp(), 'a.lock')
    const first = acquireLock(path, new Date())
    expect(first).not.toBeNull()
    expect(acquireLock(path, new Date())).toBeNull()
    first?.release()
    expect(acquireLock(path, new Date())).not.toBeNull()
})

const diffOf = (paths: string[], lines: string[] = [], status = 'M'): Diff => ({
    tree: 'tree',
    summary: {
        files: paths.map((path) => ({ path, added: 1, removed: 0 })),
        total: { added: paths.length, removed: 0 },
    },
    changes: paths.map((path) => ({ path, status })),
    addedLines: lines.map((text) => ({ path: paths[0] ?? '', text })),
    removedLines: [],
})

const finding = (over: Partial<Finding> = {}): Finding =>
    ({
        id: 'abcdef0123456789',
        watcher: 'deps',
        detector: 'deps/outdated',
        kind: 'outdated',
        title: 'Update left-pad to 1.3.1',
        evidence: { class: 'patch' },
        recipe: null,
        ...over,
    }) as Finding

const allowedFor = (
    f: Finding,
    how: 'recipe' | 'agent' = 'agent',
    extra: string[] = [],
) => pathPolicyFor(f, how, extra)
const pathsOk = (
    paths: string[],
    f: Finding,
    how: 'recipe' | 'agent' = 'agent',
    extra: string[] = [],
) => gatePaths(diffOf(paths), allowedFor(f, how, extra))

test('the path gate names every offending file and honours the size caps', () => {
    const recipe = finding({
        recipe: { commands: [], allowedPaths: ['package.json'] },
    })
    expect(pathsOk(['package.json'], recipe, 'recipe').ok).toBe(true)
    const bad = pathsOk(
        ['package.json', 'notes.xyz', '.env', '.git/config'],
        recipe,
        'recipe',
    )
    expect(bad.ok).toBe(false)
    expect(bad.detail).toContain('notes.xyz')
    expect(bad.detail).toContain('secret file name')
    expect(bad.detail).toContain('never edits')
    const big = diffOf(Array.from({ length: 25 }, (_, i) => `f${i}.txt`))
    expect(gateSize(big, DEFAULT_FIX_LIMITS).detail).toContain('files, over')
})

test('a feature build that names a dependency may touch its lockfile, no other review fix may', () => {
    const review = { watcher: 'review' as const, detector: 'review/feature' }
    expect(pathsOk(['bun.lock'], finding(review)).ok).toBe(false)
    expect(
        pathsOk(
            ['package.json', 'bun.lock'],
            finding({
                ...review,
                fix: 'feature',
                detail: 'Add a dependency on zod.',
            }),
        ).ok,
    ).toBe(true)
})

test('an agent fix is held to a per-kind table of paths', () => {
    expect(
        pathsOk(['package.json', 'bun.lock', 'src/a.ts'], finding()).ok,
    ).toBe(true)
    expect(pathsOk(['.github/workflows/ci.yml'], finding()).ok).toBe(false)
    expect(
        pathsOk(
            ['.github/workflows/ci.yml'],
            finding({ watcher: 'ci', detector: 'ci/red' }),
        ).ok,
    ).toBe(true)
    expect(
        pathsOk(
            ['.maintain.toml'],
            finding({ watcher: 'ci', detector: 'ci/red' }),
        ).ok,
    ).toBe(false)
    expect(pathsOk(['sub/.maintain.toml'], finding()).ok).toBe(false)
    expect(
        pathsOk(
            ['bun.lock'],
            finding({ watcher: 'hygiene', detector: 'hygiene/x' }),
        ).ok,
    ).toBe(false)
    expect(pathsOk(['.env'], finding()).ok).toBe(false)
    expect(pathsOk(['../outside.ts'], finding()).detail).toContain(
        'outside the repository',
    )
    expect(pathsOk(['/etc/passwd'], finding()).ok).toBe(false)
    expect(
        pathsOk(
            ['README.md', 'docs/a.md'],
            finding({ watcher: 'hygiene', detector: 'hygiene/no-readme' }),
        ).ok,
    ).toBe(true)
    expect(
        pathsOk(
            ['src/a.ts'],
            finding({ watcher: 'hygiene', detector: 'hygiene/no-readme' }),
        ).ok,
    ).toBe(false)
})

test('a repair after a recipe keeps the recipe paths plus only the extra paths it names', () => {
    const recipe = finding({
        recipe: { commands: [], allowedPaths: ['flake.lock'] },
    })
    expect(
        pathsOk(['flake.lock', 'pkg.nix'], recipe, 'recipe', ['pkg.nix']).ok,
    ).toBe(true)
    expect(
        pathsOk(['flake.lock', 'src/a.ts'], recipe, 'recipe', ['pkg.nix']).ok,
    ).toBe(false)
})

test('the test gate catches deleted and skipped tests across stacks', () => {
    expect(gateTests(diffOf(['src/a.ts'])).ok).toBe(true)
    expect(gateTests(diffOf(['tests/a.test.js'], [], 'D')).ok).toBe(false)
    expect(gateTests(diffOf(['src/a.test.ts'], [], 'D')).ok).toBe(false)
    expect(gateTests(diffOf(['a_test.go'], [], 'D')).ok).toBe(false)
    for (const line of [
        "test.skip('a', f)",
        "it.only('a', f)",
        "xit('a', f)",
        '@pytest.mark.skip',
        't.Skip("x")',
        '#[ignore]',
    ])
        expect(gateTests(diffOf(['tests/a.test.js'], [line])).ok).toBe(false)
})

test('the secret gate matches common secret shapes in added lines only', () => {
    expect(gateSecrets(diffOf(['a'], ['const a = 1'])).ok).toBe(true)
    expect(gateSecrets(diffOf(['a'], [fakeSecret()])).ok).toBe(false)
    expect(
        gateSecrets(
            diffOf(['a'], [['-----BEGIN', 'RSA PRIVATE KEY-----'].join(' ')]),
        ).ok,
    ).toBe(false)
    expect(
        gateSecrets(diffOf(['a'], [['ghp', 'a'.repeat(36)].join('_')])).ok,
    ).toBe(false)
    expect(
        gateSecrets(diffOf(['a'], ['api_key = "' + 'x'.repeat(20) + '"'])).ok,
    ).toBe(false)
})

const at = (name: string, value: string, sign = ' = '): string =>
    `${name}${sign}'${value}'`

test('a password or a key written in the code is caught whatever its name and shape', () => {
    const held = (line: string, path = 'src/db.ts') =>
        !gateSecrets(diffOf([path], [line])).ok
    const word = ['Tr0ub4dor', 'hunter2', 'xyz'].join('-')
    for (const line of [
        at('const dbPassword', word),
        at('DB_PASSWORD', word),
        at('  password', word, ': ') + ',',
        at('"smtp_pass"', word, ': '),
        at('const password: string', word),
        at('config.secret', 'letmein'),
        at('process.env.ADMIN_PASSWORD', word, ' ?? '),
        at('const mapsKey', 'q8Zr71mKx0Lw93TbVn2'),
        at('authToken', 'q8Zr71mKx0Lw93TbVn2', ': '),
    ])
        expect([line, held(line)]).toEqual([line, true])
    expect(held(`  POSTGRES_PASSWORD: ${word}`, 'compose.yml')).toBe(true)

    for (const line of [
        'const password = form.get("password")',
        'const password = process.env.DB_PASSWORD',
        at('password', 'Your password', ': '),
        at('password', 'Passwort', ': '),
        at('"password"', 'Contraseña', ': '),
        at('  resetPassword', '/reset/2', ': '),
        at('const passwordField', 'login-password-1'),
        at('const secretName', 'STRIPE_KEY_2'),
        at('type Token', 'number'),
        at('key', 'maintain-theme-2026-v2', ': '),
        at('const STORAGE_KEY', 'shop.cart.items.v2'),
        at('const password', ''),
        '<input type="password" name="password" placeholder="8 characters">',
        '<li key="opening-hours-2026-winter">',
        'if (password === "") return',
        'monkey: "banana split 2026 deluxe"',
        at('password', 'changeme-123', ': '),
    ])
        expect([line, held(line)]).toEqual([line, false])
    expect(held('  POSTGRES_PASSWORD: ${DB_PASSWORD}', 'compose.yml')).toBe(
        false,
    )
    expect(held('  id-token: write', '.github/workflows/a.yml')).toBe(false)
    expect(held(at('password', 's3cr3t-1', ': '), 'tests/login.test.ts')).toBe(
        false,
    )
})

test('autoMerge entries match by detector, detector and class, or watcher and class', () => {
    const f = finding()
    expect(matchesAutoMerge(['deps/outdated'], f)).toBe(true)
    expect(matchesAutoMerge(['deps/outdated:patch'], f)).toBe(true)
    expect(matchesAutoMerge(['deps/patch'], f)).toBe(true)
    expect(matchesAutoMerge(['deps/outdated:minor'], f)).toBe(false)
    expect(matchesAutoMerge(['deps/outdated:major', 'security/vuln'], f)).toBe(
        false,
    )
    expect(matchesAutoMerge([], f)).toBe(false)
})

test('branch names and commit messages follow the conventions', () => {
    expect(branchFor('flake-input-stale', 'abcdef0123456789')).toBe(
        'maintain/flake-input-stale-abcdef01',
    )
    expect(branchFor('Weird Kind!', 'abcdef0123456789')).toBe(
        'maintain/weird-kind-abcdef01',
    )
    const message = commitMessage(finding())
    expect(message).toBe('fix(deps): update left-pad to 1.3.1 [abcdef01]')
    expect(commitMessage(finding({ title: 'CI red on main' }))).toContain(
        'fix(deps): CI red on main',
    )
    expect(
        commitMessage(finding({ title: 'x'.repeat(200) })).length,
    ).toBeLessThanOrEqual(72)
})

test('a nix hash mismatch is repaired in the file holding the hash and recorded as a proof', async () => {
    const OLD = `sha256-${'A'.repeat(43)}=`
    const NEW = `sha256-${'B'.repeat(43)}=`
    const script = `[ -f VERSION ] || exit 1
n=$(cat tests/passing.txt)
if [ "$(cat VERSION)" = "1.0.1" ] && [ "$(cat hash.txt)" != "${NEW}" ]; then
  echo "error: hash mismatch in fixed-output derivation"
  echo "         specified: $(cat hash.txt)"
  echo "            got:    ${NEW}"
  exit 1
fi
echo " $n pass"
`
    const w: World = await makeWorld({
        files: { 'test.sh': script, 'hash.txt': OLD },
    })
    cleanups.push(() => w.cleanup())
    await w.scanAll()
    const id = w.findingId()
    const result = await attemptFix(w.env, id)
    expect(result.status).toBe('merged')
    expect(w.online('hash.txt')).toBe(NEW)
    const proofs = w.db
        .query<{ proofs: string }, [string]>(
            'SELECT proofs FROM attempts WHERE finding_id = ?',
        )
        .get(id)
    expect(proofs?.proofs).toContain('repair:nix-hash-mismatch')
    expect(getFinding(w.db, id)?.state).toBe('merged')
})

test('a gave_up finding comes back only through the fix path', () => {
    const db = openDb(':memory:')
    const [id] = seedDb(db, {
        apps: [{ id: 'a' }],
        findings: [{ app: 'a', state: 'gave_up' }],
    }) as [string]
    const now = new Date()
    expect(() => transition(db, id, 'open', { actor: 'user', now })).toThrow(
        TransitionError,
    )
    expect(
        transition(db, id, 'open', { actor: 'runner', now, viaFix: true })
            .state,
    ).toBe('open')
})

const gone = (name: string) => ({
    code: 1,
    stderr: `bwrap: execvp ${name}: No such file or directory`,
})

test('dependencies are installed from the lockfile, or without one when the app has some', async () => {
    const dir = '/clone'
    const installed = async (files: string[], exec = {}, manifest = '') => {
        const ctx = fakeCtx({
            files: Object.fromEntries(
                files.map((f) => [
                    `${dir}/${f}`,
                    f === 'package.json' ? manifest : '',
                ]),
            ),
            exec,
        })
        return { run: await installDependencies(ctx, dir, 60_000), ctx }
    }
    expect((await installed([])).run).toBeNull()
    expect((await installed(['package.json'])).run).toBeNull()
    const npm = await installed(['package.json', 'package-lock.json'], {
        'npm ci': { stdout: 'added 1 package' },
    })
    expect(npm.run?.ok).toBe(true)
    expect(npm.ctx.calls.filter((c) => c.kind === 'exec')).toHaveLength(1)
    const bun = await installed(['package.json', 'bun.lock'], {
        'bun install --frozen-lockfile': {
            code: 1,
            stderr: 'lockfile changed',
        },
        'bun install --no-save': { stdout: 'installed' },
    })
    expect(bun.run?.ok).toBe(true)
    const loose = 'npm install --no-package-lock --no-audit --no-fund'
    const some = '{"dependencies":{"left":"1"}}'
    const free = await installed(['package.json'], { [loose]: {} }, some)
    expect(free.run).toMatchObject({ ok: true, missing: null })
    const none = await installed(
        ['package.json'],
        { [loose]: gone('npm'), 'bun install --no-save': gone('bun') },
        some,
    )
    expect(none.run).toMatchObject({ ok: false, missing: 'npm' })
    const broken = await installed(
        ['package.json'],
        {
            [loose]: { code: 1, stderr: 'no such version' },
            'bun install --no-save': gone('bun'),
        },
        some,
    )
    expect(broken.run).toMatchObject({ ok: false, missing: null })
    expect(broken.run?.output).toContain('no such version')
})

test('a tool that is not installed is a failed run naming it, never a throw', async () => {
    const result = await realCtx({ quiet: true }).exec(
        'maintain-no-such-tool',
        ['--version'],
    )
    expect(result).toMatchObject({
        code: 127,
        missing: 'maintain-no-such-tool',
        timedOut: false,
    })
    expect(result.stderr).toContain('maintain-no-such-tool')
    expect(missingIn(result.stderr)).toBe('maintain-no-such-tool')
    const run = await installDependencies(
        {
            ...fakeCtx({ files: { '/c/package.json': '', '/c/bun.lock': '' } }),
            exec: async () => result,
        },
        '/c',
        1000,
    )
    expect(run?.ok).toBe(false)
    expect(run?.output).toContain('maintain-no-such-tool')
})
