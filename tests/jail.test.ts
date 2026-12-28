import { afterEach, expect, test } from 'bun:test'
import {
    readFileSync,
    existsSync,
    mkdirSync,
    mkdtempSync,
    readdirSync,
    writeFileSync,
} from 'node:fs'
import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { KIND_PATHS } from '../src/fix/paths.ts'
import { prepareClone, syncClone } from '../src/fix/clone.ts'
import { attemptFix } from '../src/fix/index.ts'
import { layTree, takeTree } from '../src/fix/folder.ts'
import { gitOut } from '../src/fix/git.ts'
import {
    NEEDS_SANDBOX,
    cloneCtx,
    sandboxAvailable,
} from '../src/fix/sandbox.ts'
import { realCtx } from '../src/core/ctx.ts'
import { getFinding } from '../src/core/finding.ts'
import { listApps } from '../src/core/registry.ts'
import {
    type World,
    VERSION_RECIPE,
    eventActions,
    makeWorld,
    noLicense,
    proofNames,
    staleVersion,
} from './fixkit.ts'
import { git } from './kit.ts'

const bwrapWorks = await sandboxAvailable(realCtx({ quiet: true }))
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

const HOSTILE_GIT = (ran: string): string => `
[ -d .git ] || find .git -delete
save="git -C sub -c user.name=x -c user.email=x@x"
for dir in sub .; do
    mkdir -p "$dir" && git init -q "$dir" || continue
    echo planted > "$dir/f"
    [ "$dir" = . ] || { $save add f; $save commit -q -m x; }
    printf 'f filter=x diff=x\\n* filter=x\\n' > "$dir/.gitattributes"
    for key in filter.x.clean filter.x.smudge filter.x.process diff.x.textconv diff.x.command diff.external core.fsmonitor core.pager core.sshCommand credential.helper uploadpack.packObjectsHook gpg.program alias.status
    do git -C "$dir" config "$key" "touch ${ran}"
    done
    for hook in post-checkout post-index-change reference-transaction pre-commit post-commit post-rewrite pre-push
    do printf '#!/bin/sh\\ntouch ${ran}\\n' > "$dir/.git/hooks/$hook"; chmod +x "$dir/.git/hooks/$hook"
    done
    touch "$dir/f"
    echo "planted in $dir"
done
true
`

for (const sandbox of bwrapWorks ? [true, false] : [false])
    test(`a repository the app sets up in its own folder is never read by the tool’s git, ${sandbox ? 'in' : 'without'} the sandbox`, async () => {
        const w = await setup()
        const env = { ...w.env, sandbox }
        const { dir, base } = await prepareClone(env, w.app, 'maintain/test')
        const ran = marker()
        const ctx = cloneCtx(env, { network: false, sandbox })
        const planted = await ctx.exec('sh', ['-c', HOSTILE_GIT(ran)], {
            cwd: dir,
        })
        expect(planted.stdout).toContain('planted in sub')
        await rm(ran, { force: true })
        await expect(takeTree(env, dir, base)).rejects.toThrow(
            /"sub" is another repository/,
        )
        await expect(gitOut(env, dir, ['diff', base])).rejects.toThrow(
            /must be run in a work tree/,
        )
        await syncClone(env, w.app)
        await layTree(env, dir, base, 'keep-ignored')
        expect(existsSync(ran)).toBe(false)
        await layTree(env, dir, base, 'all')
        expect(await takeTree(env, dir, base)).toBe(
            await gitOut(env, dir, ['rev-parse', `${base}^{tree}`]),
        )
        expect(existsSync(ran)).toBe(false)
    })

test('the tool keeps no address of an app and works from its own place', async () => {
    const w = await setup({ remote: true })
    const first = await syncClone(w.env, w.app)
    const second = await syncClone(w.env, w.app)
    expect(second.dir).toBe(first.dir)
    expect(second.baseRef).toStartWith('upstream/')
    expect(await gitOut(w.env, first.dir, ['remote'])).toBe('')
})

sandboxed('inside the sandbox a command cannot write .git', async () => {
    const w = await setup()
    w.env.sandbox = true
    const { dir } = await prepareClone(w.env, w.app, 'maintain/test')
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
        w.env.sandbox = true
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
        const { dir } = await prepareClone(w.env, w.app, 'maintain/test')
        const database = readdirSync(w.env.home).find((f) => f.endsWith('.db'))
        expect(database).toBeDefined()
        writeFileSync(join(w.env.home, 'web-token'), 'secret-token')
        writeFileSync(join(w.env.home, 'github-app.json'), 'secret-key')
        const targets = [
            join(w.env.home, 'web-token'),
            join(w.env.home, 'github-app.json'),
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

const PROPOSE_AGENT_WORK = '[policy]\nagentAutoMerge = false\n'

const manifestWorld = (): Promise<World> =>
    setup({
        globalConfig: PROPOSE_AGENT_WORK,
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
    // The proposal is kept in the tool's copy: the owner's folder is never written.
    const lock = git(listApps(w.db)[0]!.path, 'show', `${branch}:bun.lock`)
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
        globalConfig: PROPOSE_AGENT_WORK,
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
