import { expect, test } from 'bun:test'
import { fakeCtx } from '../src/core/ctx.ts'
import type { App } from '../src/core/registry.ts'
import { secret } from '../src/detectors/security/gitleaks.ts'
import { isFixture } from '../src/detectors/security/common.ts'
import { secretFile } from '../src/detectors/security/secret-file.ts'

const app: App = {
    id: 'demo',
    name: 'demo',
    path: '/repo',
    remote: null,
    defaultBranch: 'main',
    stacks: ['bun'],
    tier: 'side',
    policy: {},
    paused: false,
    addedAt: '2026-01-01T00:00:00.000Z',
}

const LS = 'git ls-files -z'
const UNTRACKED = 'git ls-files --others --directory -z'
const GITLEAKS =
    'gitleaks dir . --report-format json --report-path - --redact --no-banner --exit-code 0'
const names = (...files: string[]) => ({ stdout: files.join('\0') + '\0' })
const leak = (File: string, StartLine = 1, RuleID = 'generic-api-key') => ({
    RuleID,
    File,
    StartLine,
    Secret: 'REDACTED',
})

function gitleaks(
    leaks: ReturnType<typeof leak>[],
    tracked: string[],
    files: Record<string, string> = {},
) {
    return fakeCtx({
        files,
        exec: {
            [LS]: names(...tracked),
            [UNTRACKED]: names(),
            [GITLEAKS]: { stdout: JSON.stringify(leaks) },
        },
    })
}

test('default fixture globs match fixtures by construction and nothing else', () => {
    const config = { allow: [], history: false }
    for (const path of [
        'tests/fixtures/tls/site.key',
        'fixtures/a.json',
        'src/__fixtures__/a.ts',
        'pkg/testdata/x.txt',
        'src/run.test.ts',
        'web-push.spec.ts',
        'tests/keys/a.pem',
        'nix/service-test.py',
        'nix/service-test.nix',
        'nix/test.nix',
    ])
        expect(isFixture(path, config)).toBe(true)
    for (const path of ['src/config.ts', 'keys/deploy.pem', 'nix/module.nix'])
        expect(isFixture(path, config)).toBe(false)
    expect(isFixture('src/a.test.ts', { ...config, fixtures: [] })).toBe(false)
})

test('secret: a fixture is info with a title saying so, a real file stays high', async () => {
    const ctx = gitleaks(
        [leak('src/run.test.ts'), leak('src/config.ts', 3)],
        ['src/run.test.ts', 'src/config.ts'],
        {
            '/repo/src/run.test.ts': 'const t = "x"\n',
            '/repo/src/config.ts': 'a\nb\nconst k = "q8d7s6a5d4f3g2h1j"\n',
        },
    )
    const found = await secret.run(app, ctx)
    const fixture = found.find((f) => f.subject.startsWith('src/run.test.ts'))
    expect(fixture).toMatchObject({
        severity: 'info',
        title: 'src/run.test.ts looks like a test fixture',
    })
    expect(fixture?.evidence).toMatchObject({
        fixture: true,
        allowLine: 'allow = ["src/run.test.ts"]',
    })
    expect(
        found.find((f) => f.subject.startsWith('src/config.ts')),
    ).toMatchObject({ severity: 'high' })
})

test('secret: [security] fixtures replaces the default list', async () => {
    const ctx = gitleaks([leak('src/run.test.ts')], ['src/run.test.ts'], {
        '/repo/.maintain.toml': '[security]\nfixtures = ["spec-data/**"]\n',
        '/repo/src/run.test.ts': 'x\n',
    })
    const [found] = await secret.run(app, ctx)
    expect(found?.severity).toBe('high')
})

test('secret: an IndexNow key and a publishable key are not secrets', async () => {
    const key = 'a1b2c3d4e5f60718293a4b5c6d7e8f90'
    const ctx = gitleaks(
        [leak('shared/site.ts'), leak('src/pay.ts'), leak('src/served.ts')],
        ['shared/site.ts', 'src/pay.ts', 'src/served.ts', `public/${key}.txt`],
        {
            '/repo/shared/site.ts': `export const INDEXNOW_KEY = '${key}'\n`,
            '/repo/src/pay.ts': "const pk = 'pk_live_51HabcdefghijKLMNOP'\n",
            '/repo/src/served.ts': `const k = '${key}'\n`,
        },
    )
    expect(await secret.run(app, ctx)).toEqual([])
})

test('secret: a file secret-file already reports is not reported twice', async () => {
    const ctx = gitleaks(
        [leak('tests/fixtures/tls/site.key', 1, 'private-key')],
        ['tests/fixtures/tls/site.key'],
        {
            '/repo/tests/fixtures/tls/site.key':
                '-----BEGIN PRIVATE KEY-----\n',
        },
    )
    expect(await secret.run(app, ctx)).toEqual([])
    const files = await secretFile.run(app, ctx)
    expect(files).toHaveLength(1)
    expect(files[0]).toMatchObject({
        severity: 'info',
        title: 'tests/fixtures/tls/site.key looks like a test fixture',
    })
})

test('secret-file: a public key or certificate in a .pem is not a secret', async () => {
    const ctx = fakeCtx({
        files: {
            '/repo/keys/public.pem': '-----BEGIN PUBLIC KEY-----\nabc\n',
            '/repo/keys/private.pem': '-----BEGIN PRIVATE KEY-----\nabc\n',
        },
        exec: { [LS]: names('keys/public.pem', 'keys/private.pem') },
    })
    const found = await secretFile.run(app, ctx)
    expect(found.map((f) => [f.subject, f.severity])).toEqual([
        ['keys/private.pem', 'high'],
    ])
    expect(found[0]?.evidence).toMatchObject({
        allowLine: 'allow = ["keys/private.pem"]',
    })
})
