import { expect, test } from 'bun:test'
import { readdirSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fakeCtx } from '../src/core/ctx.ts'
import { SECRET_SHAPES } from '../src/core/secrets.ts'
import { git } from './kit.ts'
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

const PEM = ['PRIVATE', 'KEY'].join(' ')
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
            '/repo/tests/fixtures/tls/site.key': `-----BEGIN ${PEM}-----\n`,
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
            '/repo/keys/private.pem': `-----BEGIN ${PEM}-----\nabc\n`,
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

function leakAt(
    File: string,
    line: string,
    span: string,
    RuleID = 'generic-api-key',
    StartLine = 1,
) {
    const StartColumn = line.indexOf(span) + 1
    return {
        RuleID,
        File,
        StartLine,
        StartColumn,
        EndColumn: StartColumn + span.length - 1,
        Entropy: 3.2,
        Secret: 'REDACTED',
    }
}

const FALSE_ALARMS: [string, string, string, string][] = [
    [
        'a library name',
        'install.sh',
        '    "libxcb-keysyms.so.1": "libxcb-keysyms1 xcb-util-keysyms",',
        '"libxcb-keysyms1',
    ],
    [
        'a keyboard shortcut',
        'src/controller/mod.rs',
        '            keys: "Ctrl+Shift+F12".into(),',
        'keys: "Ctrl+Shift+F12"',
    ],
    [
        'a localStorage key name',
        'pages/simulator/index.html',
        "const KEY = 'simulator-wealth-2'",
        "KEY = 'simulator-wealth-2'",
    ],
    [
        'an IndexNow key in a recipe',
        'justfile',
        '    key=92f1262e8b0a4c7d9e3f51a6b8c0d2e4',
        'key=92f1262e8b0a4c7d9e3f51a6b8c0d2e4',
    ],
]

test('secret: the false alarms of a real fleet report nothing at high', async () => {
    for (const [what, file, line, span] of FALSE_ALARMS) {
        const body =
            file === 'justfile' ?
                `indexnow:\n    # IndexNow key, served as a public .txt file\n${line}\n`
            :   `${line}\n`
        const lineNo = file === 'justfile' ? 3 : 1
        const ctx = gitleaks(
            [leakAt(file, line, span, 'generic-api-key', lineNo)],
            [file],
            { [`/repo/${file}`]: body },
        )
        const found = await secret.run(app, ctx)
        expect(
            found.filter((f) => f.severity === 'high'),
            what,
        ).toEqual([])
    }
})

test('secret: test data at any depth is info and a protocol fixture is not a secret', async () => {
    const line =
        '"data/key.json" = \'{"key": "0123456789ABCDEF0123456789ABCDEF"}\''
    const span = 'key": "0123456789ABCDEF0123456789ABCDEF'
    const files = [
        'sources/steam/tests/protocol.toml',
        'tests/test_steam.py',
        'a/b/c/tests/deep/data.json',
    ]
    for (const file of files) {
        const ctx = gitleaks([leakAt(file, line, span)], [file], {
            [`/repo/${file}`]: `${line}\n`,
        })
        const [found] = await secret.run(app, ctx)
        expect(found, file).toMatchObject({
            severity: 'info',
            evidence: { judgedBy: 'test-path' },
        })
        expect(found?.detail).not.toContain('Rotate')
    }
})

test('secret: a real-looking generic key stays high, shows the redacted match and says rotate it', async () => {
    const line = "const apiKey = 'k3J9xQ2mZ7vB1nR8tW5yL0pD4sH6'"
    const ctx = gitleaks(
        [leakAt('src/api.ts', line, "apiKey = 'k3J9xQ2mZ7vB1nR8tW5yL0pD4sH6'")],
        ['src/api.ts'],
        { '/repo/src/api.ts': `${line}\n` },
    )
    const [found] = await secret.run(app, ctx)
    expect(found).toMatchObject({
        severity: 'high',
        subject: 'src/api.ts',
        evidence: {
            judgedBy: 'generic-high-entropy',
            lines: [1],
            preview: 'k3J9… (28 characters)',
        },
    })
    expect(found?.detail).toContain('line 1')
    expect(found?.detail).toContain('Rotate it')
    expect(JSON.stringify(found)).not.toContain('k3J9xQ2mZ7vB1nR8tW5yL0pD4sH6')
})

test('secret: a provider pattern stays high in a test folder unless it is a documented dummy', async () => {
    const real = `${'AKIA'}${'QYLPMN5HHHFPZAM2'}`
    const dummy = `${'AKIA'}${'IOSFODNN7EXAMPLE'}`
    const file = 'tests/aws.test.ts'
    const lines = [`const a = '${real}'`, `const b = '${dummy}'`]
    const ctx = gitleaks(
        [
            leakAt(file, lines[0] as string, real, 'aws-access-token', 1),
            leakAt(file, lines[1] as string, dummy, 'aws-access-token', 2),
        ],
        [file],
        { [`/repo/${file}`]: lines.join('\n') },
    )
    const found = await secret.run(app, ctx)
    expect(found).toHaveLength(1)
    expect(found[0]).toMatchObject({
        severity: 'high',
        evidence: { judgedBy: 'provider-pattern', lines: [1] },
    })
})

test('secret: one file with two rules is one finding, not two', async () => {
    const line = "const apiKey = 'k3J9xQ2mZ7vB1nR8tW5yL0pD4sH6'"
    const file = 'tests/secrets.test.ts'
    const ctx = gitleaks(
        [
            leakAt(file, line, 'k3J9xQ2mZ7vB1nR8tW5yL0pD4sH6'),
            leakAt(file, line, 'k3J9xQ2mZ7vB1nR8tW5yL0pD4sH6', 'private-key'),
        ],
        [file],
        { [`/repo/${file}`]: `${line}\n` },
    )
    expect(await secret.run(app, ctx)).toHaveLength(1)
})

test('secret-file: an .env.test whose header says test fixtures is info', async () => {
    const ctx = fakeCtx({
        files: {
            '/repo/.env.test': '# Pure test fixtures, no real secrets\nA=b\n',
            '/repo/.env.local': '# local\nA=b\n',
        },
        exec: { [LS]: names('.env.test', '.env.local') },
    })
    const found = await secretFile.run(app, ctx)
    expect(found.map((f) => [f.subject, f.severity])).toEqual([
        ['.env.local', 'high'],
        ['.env.test', 'info'],
    ])
})

test('the tool scanning its own tree with its secret rules finds nothing', () => {
    const skipped = new Set([
        'node_modules',
        '.git',
        'dist',
        '.claude',
        'playwright-report',
        'test-results',
    ])
    const files = (
        readdirSync(resolve(import.meta.dirname, '..'), {
            recursive: true,
        }) as string[]
    ).filter(
        (file) =>
            !file.split('/').some((part) => skipped.has(part))
            && /\.(ts|svelte|md|json|toml|nix|sh|yml)$/.test(file),
    )
    const hits = files.flatMap((file) =>
        readFileSync(resolve(import.meta.dirname, '..', file), 'utf8')
            .split('\n')
            .flatMap((line, i) =>
                SECRET_SHAPES.some(({ pattern }) => pattern.test(line)) ?
                    [`${file}:${i + 1}`]
                :   [],
            ),
    )
    expect(hits).toEqual([])
})
