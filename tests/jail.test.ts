import { afterEach, expect, test } from 'bun:test'
import {
    appendFileSync,
    readFileSync,
    existsSync,
    mkdirSync,
    mkdtempSync,
    readdirSync,
    writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { KIND_PATHS } from '../src/fix/paths.ts'
import { FixError } from '../src/fix/env.ts'
import { syncClone } from '../src/fix/clone.ts'
import { attemptFix } from '../src/fix/index.ts'
import { git, gitOut } from '../src/fix/git.ts'
import { NEEDS_SANDBOX, cloneCtx } from '../src/fix/sandbox.ts'
import { getFinding } from '../src/core/finding.ts'
import {
    type World,
    VERSION_RECIPE,
    eventActions,
    makeWorld,
    noLicense,
    proofNames,
    staleVersion,
} from './fixkit.ts'

const bwrapWorks =
    Bun.which('bwrap') !== null
    && Bun.spawnSync([
        'bwrap',
        '--unshare-pid',
        '--unshare-ipc',
        '--unshare-net',
        '--ro-bind',
        '/',
        '/',
        '--dev',
        '/dev',
        '--proc',
        '/proc',
        '--tmpfs',
        '/tmp',
        'true',
    ]).exitCode === 0
const sandboxed = test.skipIf(!bwrapWorks)

let world: World | null = null
let realHome: string | undefined
afterEach(() => {
    world?.cleanup()
    world = null
    if (realHome !== undefined) process.env.HOME = realHome
    realHome = undefined
})

async function setup(options: Parameters<typeof makeWorld>[0] = {}) {
    world = await makeWorld(options)
    await world.scanAll()
    return world
}

const marker = (): string =>
    join(mkdtempSync(join(tmpdir(), 'jail-marker-')), 'ran')

test('a hook planted in the clone does not run when the tool uses git', async () => {
    const w = await setup()
    const { dir } = await syncClone(w.env, w.app)
    const ran = marker()
    for (const hook of ['post-checkout', 'reference-transaction', 'pre-commit'])
        writeFileSync(
            join(dir, '.git', 'hooks', hook),
            `#!/bin/sh\ntouch ${ran}\n`,
            { mode: 0o755 },
        )
    await gitOut(w.env, dir, ['checkout', '-q', '--detach', 'HEAD'])
    await gitOut(w.env, dir, ['commit', '-q', '--allow-empty', '-m', 'x'])
    expect(existsSync(ran)).toBe(false)
})

test('a git setting added to the clone after it was made stops every git command there', async () => {
    const w = await setup()
    const { dir } = await syncClone(w.env, w.app)
    const ran = marker()
    writeFileSync(join(dir, 'fsmonitor.sh'), `#!/bin/sh\ntouch ${ran}\n`, {
        mode: 0o755,
    })
    appendFileSync(
        join(dir, '.git', 'config'),
        `[core]\n\tfsmonitor = ${join(dir, 'fsmonitor.sh')}\n[alias]\n\tstatus = !touch ${ran}\n`,
    )
    expect(git(w.env, dir, ['status'])).rejects.toThrow(FixError)
    expect(git(w.env, dir, ['status'])).rejects.toThrow(
        /gained core\.fsmonitor/,
    )
    expect(existsSync(ran)).toBe(false)
})

test('the tool still adds its own remote to a clone and keeps working', async () => {
    const w = await setup({ remote: true })
    const first = await syncClone(w.env, w.app)
    const second = await syncClone(w.env, w.app)
    expect(second.dir).toBe(first.dir)
    expect((await gitOut(w.env, first.dir, ['remote'])).split('\n')).toContain(
        'upstream',
    )
})

sandboxed('inside the sandbox a command cannot write .git', async () => {
    const w = await setup()
    const { dir } = await syncClone(w.env, w.app)
    const ctx = cloneCtx(w.env, { network: false, sandbox: true })
    const hook = join(dir, '.git', 'hooks', 'post-checkout')
    const result = await ctx.exec(
        'sh',
        ['-c', `printf '#!/bin/sh\\n' > ${hook}; echo ok > ${dir}/inside.txt`],
        { cwd: dir },
    )
    expect(existsSync(hook)).toBe(false)
    expect(existsSync(join(dir, 'inside.txt'))).toBe(true)
    expect(result.code).toBe(0)
    const config = await ctx.exec('sh', ['-c', 'echo x >> .git/config'], {
        cwd: dir,
    })
    expect(config.code).not.toBe(0)
})

sandboxed(
    'inside the sandbox the owner’s files and the tool’s data are not there',
    async () => {
        const w = await setup()
        const fake = mkdtempSync(join(tmpdir(), 'jail-home-'))
        for (const [path, text] of Object.entries({
            '.config/gh/hosts.yml': 'oauth_token: secret',
            '.npmrc': '//registry:_authToken=secret',
            '.local/state/other-app/state.db': 'secret',
            'Projects/other-repo/.env': 'KEY=secret',
        })) {
            mkdirSync(join(fake, path, '..'), { recursive: true })
            writeFileSync(join(fake, path), text)
        }
        realHome = process.env.HOME
        process.env.HOME = fake
        const { dir } = await syncClone(w.env, w.app)
        const database = readdirSync(w.env.home).find((f) => f.endsWith('.db'))
        expect(database).toBeDefined()
        writeFileSync(join(w.env.home, 'web-token'), 'secret-token')
        const targets = [
            join(w.env.home, 'web-token'),
            join(fake, '.config/gh/hosts.yml'),
            join(fake, '.npmrc'),
            join(fake, '.local/state/other-app/state.db'),
            join(fake, 'Projects/other-repo/.env'),
            join(w.env.home, database as string),
        ]
        for (const network of [false, true]) {
            const ctx = cloneCtx(w.env, { network, sandbox: true })
            for (const target of targets) {
                const read = await ctx.exec('sh', ['-c', `cat ${target}`], {
                    cwd: dir,
                })
                expect(read.stdout).not.toContain('secret')
                expect(read.code).not.toBe(0)
            }
            const listing = await ctx.exec('sh', ['-c', `ls -A ${fake}`], {
                cwd: dir,
            })
            expect(listing.stdout.trim()).toBe('')
            const own = await ctx.exec('sh', ['-c', 'cat VERSION'], {
                cwd: dir,
            })
            expect(own.code).toBe(0)
        }
    },
)

test('without a sandbox a fix does not run unless the owner allows it', async () => {
    const w = await setup()
    const env = { ...w.env, sandbox: false, allowUnsandboxed: undefined }
    const id = w.findingId()
    const first = await attemptFix(env, id)
    expect(first.status).toBe('skipped')
    expect(first.reason).toBe(NEEDS_SANDBOX)
    expect(first.reason).toContain('install bubblewrap')
    await attemptFix(env, id)
    expect(
        eventActions(w.db, id).filter((a) => a === 'needs_sandbox'),
    ).toHaveLength(1)
    expect(eventActions(w.db, id)).not.toContain('fix_started')
    mkdirSync(env.configDir, { recursive: true })
    writeFileSync(
        join(env.configDir, 'config.toml'),
        '[fix]\nallowUnsandboxed = true\n',
    )
    expect((await attemptFix(env, id)).status).toBe('merged')
})

test('allowUnsandboxed is the owner’s setting only, a repository cannot turn it on', async () => {
    const w = await setup({ config: '[fix]\nallowUnsandboxed = true\n' })
    const env = { ...w.env, sandbox: false, allowUnsandboxed: undefined }
    expect(attemptFix(env, w.findingId())).rejects.toThrow(/allowUnsandboxed/)
})

const LOCAL = (name: string): string =>
    `{\n  "name": "${name}",\n  "version": "1.0.0"\n}\n`
const pkg = (...deps: string[]): string =>
    JSON.stringify({
        name: 'app',
        version: '1.0.0',
        dependencies: Object.fromEntries(deps.map((d) => [d, `file:./${d}`])),
    })

function bunLock(): string {
    const dir = mkdtempSync(join(tmpdir(), 'jail-lock-'))
    mkdirSync(join(dir, 'dep-a'))
    writeFileSync(join(dir, 'package.json'), pkg('dep-a'))
    writeFileSync(join(dir, 'dep-a/package.json'), LOCAL('dep-a'))
    const run = Bun.spawnSync(['bun', 'install'], {
        cwd: dir,
        env: { ...process.env, HOME: dir },
    })
    expect(run.exitCode).toBe(0)
    return readFileSync(join(dir, 'bun.lock'), 'utf8')
}

const manifestWorld = (): Promise<World> =>
    setup({
        detectors: [staleVersion(VERSION_RECIPE, 'agent'), noLicense],
        files: {
            'package.json': pkg('dep-a'),
            'bun.lock': bunLock(),
            'dep-a/package.json': LOCAL('dep-a'),
            'dep-b/package.json': LOCAL('dep-b'),
        },
    })

const agentEdit = (manifest: string): string =>
    `cp latest.txt VERSION\ncat > package.json <<'JSON'\n${manifest}JSON\necho '// forged' >> bun.lock\n`

test('an agent that edits a manifest gets a fresh install, and the lockfile it produces is in the diff', async () => {
    const w = await manifestWorld()
    w.stub.mode('success', agentEdit(pkg('dep-a', 'dep-b')))
    const id = w.findingId()
    const result = await attemptFix(w.env, id)
    expect(result.status).toBe('proposed')
    const proofs = proofNames(w.db, id)
    expect(proofs.find((p) => p.name === 'reinstall')?.ok).toBe(true)
    expect(proofs.find((p) => p.name === 'gate:lockfile')?.ok).toBe(true)
    const branch = getFinding(w.db, id)?.branch as string
    const lock = w.repo.git('show', `${branch}:bun.lock`)
    expect(lock).toContain('dep-b')
    expect(lock).not.toContain('forged')
})

test('a manifest edit whose install cannot be refreshed is refused by the lockfile gate', async () => {
    const w = await manifestWorld()
    w.stub.mode('success', agentEdit(pkg('dep-a', 'dep-missing')))
    const id = w.findingId()
    const result = await attemptFix(w.env, id)
    expect(result.status).toBe('failed_gate')
    expect(result.reason).toContain('the lockfile and the manifest disagree')
    expect(
        proofNames(w.db, id).find((p) => p.name === 'gate:lockfile')?.ok,
    ).toBe(false)
})

test('an agent edit that touches no manifest runs no install', async () => {
    const w = await setup({
        detectors: [staleVersion(VERSION_RECIPE, 'agent'), noLicense],
    })
    w.stub.mode('success', 'cp latest.txt VERSION')
    const id = w.findingId()
    await attemptFix(w.env, id)
    expect(proofNames(w.db, id).map((p) => p.name)).not.toContain('reinstall')
})

test('an agent build that only adds test files passes the test-integrity gate and says so', async () => {
    const w = await setup({
        detectors: [staleVersion(VERSION_RECIPE, 'agent'), noLicense],
    })
    w.stub.mode(
        'success',
        'cp latest.txt VERSION\nprintf "test(\'b\', () => { expect(1).toBe(1) })\\n" > tests/b.test.js',
    )
    const id = w.findingId()
    const result = await attemptFix(w.env, id)
    expect(result.status).toBe('proposed')
    const gate = proofNames(w.db, id).find(
        (p) => p.name === 'gate:test-integrity',
    )
    expect(gate?.ok).toBe(true)
    expect(gate?.detail).toContain('added 1 test file (tests/b.test.js)')
})

test('security/vuln has its own row in the per-kind path table', () => {
    expect(Object.keys(KIND_PATHS)).toContain('security/vuln')
    const row = KIND_PATHS['security/vuln']
    expect(row?.deny).toContain('.github/**')
    expect(row?.allow).toContain('**/package.json')
    expect(row?.allow).toContain('**/Cargo.lock')
})

test('a vulnerability fix whose manifest and lockfile disagree afterwards is refused in plain words', async () => {
    const recipe = {
        commands: [
            [
                'sh',
                '-c',
                `printf '%s' '${pkg('dep-a', 'dep-missing')}' > package.json`,
            ],
        ],
        allowedPaths: ['package.json'],
    }
    const stale = staleVersion(recipe)
    const w = await setup({
        detectors: [
            {
                ...stale,
                id: 'security/vuln',
                watcher: 'security',
                async run(app, ctx) {
                    const manifest = await ctx.readFile(
                        join(app.path, 'package.json'),
                    )
                    return manifest?.includes('dep-missing') ?
                            []
                        :   stale.run(app, ctx)
                },
            },
        ],
        files: {
            'package.json': pkg('dep-a'),
            'bun.lock': bunLock(),
            'dep-a/package.json': LOCAL('dep-a'),
        },
    })
    const id = (
        w.db
            .query<{ id: string }, []>(
                "SELECT id FROM findings WHERE detector = 'security/vuln' LIMIT 1",
            )
            .get() as { id: string }
    ).id
    const result = await attemptFix(w.env, id)
    expect(result.status).toBe('failed_gate')
    expect(result.reason).toContain('the lockfile and the manifest disagree')
})

test('a sandboxed command without a folder is refused, not run on the host', async () => {
    const w = await makeWorld()
    const ctx = cloneCtx(w.env, { network: false, sandbox: true })
    expect(() => ctx.exec('true', [])).toThrow('needs a cwd')
})
