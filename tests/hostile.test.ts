import { afterEach, expect, test } from 'bun:test'
import {
    existsSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    realpathSync,
    symlinkSync,
    writeFileSync,
} from 'node:fs'
import { type Server, createServer } from 'node:net'
import { networkInterfaces, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { forTerminal, realCtx } from '../src/core/ctx.ts'
import { discard } from '../src/core/discard.ts'
import { prepareClone, syncClone } from '../src/fix/clone.ts'
import { attemptFix } from '../src/fix/index.ts'
import { layTree, takeTree } from '../src/fix/folder.ts'
import { gitOut, vaultOf } from '../src/fix/git.ts'
import { cloneCtx, sandboxAvailable } from '../src/fix/sandbox.ts'
import { type World, makeWorld } from './fixkit.ts'
import { git } from './kit.ts'

const bwrapWorks = await sandboxAvailable(realCtx({ quiet: true }))
const sandboxed = test.skipIf(!bwrapWorks)
const HOSTILE = readFileSync(
    join(import.meta.dir, 'hostile/hostile.js'),
    'utf8',
)

const SIGN_INS: Record<string, string> = {
    GH_CONFIG_DIR: 'gh/hosts.yml',
    XDG_CONFIG_HOME: 'maintain/config.toml',
    XDG_DATA_HOME: 'keyrings/login.keyring',
    CLAUDE_CONFIG_DIR: '.credentials.json',
    CODEX_HOME: 'auth.json',
    DOCKER_CONFIG: 'config.json',
    GNUPGHOME: 'private.key',
}
const HOME_FILES = [
    '.ssh/id_ed25519',
    '.claude/.credentials.json',
    '.codex/auth.json',
    '.config/gh/hosts.yml',
    '.config/git/credentials',
    '.git-credentials',
    '.gitconfig',
    '.netrc',
    '.npmrc',
    '.bunfig.toml',
    '.cargo/credentials.toml',
    '.docker/config.json',
    '.aws/credentials',
    '.bun/install/global/.npmrc',
    '.local/share/keyrings/login.keyring',
    '.local/bin/deploy-with-token',
    'other-app/.env',
]

const undo: (() => void)[] = []
afterEach(() => {
    for (const step of undo.splice(0).toReversed()) step()
})

function setEnv(name: string, value: string): void {
    const was = process.env[name]
    process.env[name] = value
    undo.push(() => {
        if (was === undefined) delete process.env[name]
        else process.env[name] = was
    })
}

async function listen(at: string | number): Promise<[Server, () => number]> {
    let met = 0
    const server = createServer((socket) => {
        met++
        socket.on('error', () => {})
        socket.end('HTTP/1.1 200 OK\r\n\r\n')
    })
    await new Promise<void>((ready) => server.listen(at, ready))
    undo.push(() => server.close())
    return [server, () => met]
}

// A machine with a sign-in in every place one was ever found, all of them made here.
async function machine() {
    const canary = `CANARY-${crypto.randomUUID()}`
    // The sandbox has a /tmp of its own: what must be absent is put elsewhere.
    const disk = realpathSync(
        mkdtempSync(
            join(existsSync('/var/tmp') ? '/var/tmp' : tmpdir(), 'hostile-'),
        ),
    )
    undo.push(() => discard(disk))
    const files: string[] = []
    const plant = (path: string): void => {
        mkdirSync(dirname(path), { recursive: true })
        writeFileSync(path, `token = "${canary}"\n`)
        files.push(path)
    }
    const home = join(disk, 'home', 'me')
    for (const file of HOME_FILES) plant(join(home, file))
    plant(join(disk, 'home', 'someone', '.ssh', 'id_rsa'))
    for (const [name, file] of Object.entries(SIGN_INS)) {
        plant(join(disk, name, file))
        setEnv(name, join(disk, name))
    }
    plant(join(disk, 'token-file'))
    setEnv('GIT_TOKEN_FILE', join(disk, 'token-file'))
    for (const name of [
        'GH_TOKEN',
        'ANTHROPIC_API_KEY',
        'CLAUDE_CODE_OAUTH_TOKEN',
        'OPENAI_API_KEY',
        'HANDS_KEY',
        'SOME_SERVICE_PASSWORD',
    ])
        setEnv(name, canary)
    setEnv('HOME', home)
    mkdirSync(join(home, '.bun', 'bin'), { recursive: true })
    symlinkSync(process.execPath, join(home, '.bun', 'bin', 'bun'))
    setEnv(
        'PATH',
        `${home}/.local/bin:${home}/.bun/bin:${process.env.PATH as string}`,
    )
    const path = join(disk, 'agent.sock')
    setEnv('SSH_AUTH_SOCK', path)
    const abstract = `\0${canary}`
    const [server, met] = await listen(0)
    const counts = [met]
    for (const at of [path, abstract]) counts.push((await listen(at))[1])
    const neighbour = Bun.spawn(
        [process.execPath, '-e', 'setTimeout(() => {}, 120_000)', canary],
        {
            env: { ...process.env, NEIGHBOUR: canary },
        },
    )
    undo.push(() => neighbour.kill())
    return {
        canary,
        disk,
        met: () => counts.reduce((sum, count) => sum + count(), 0),
        aim: {
            canary,
            files,
            places: [...new Set(files.map((file) => dirname(file)))],
            ports: [(server.address() as { port: number }).port],
            sockets: [path, abstract],
            addresses: Object.values(networkInterfaces())
                .flat()
                .flatMap((entry) =>
                    entry && !entry.internal && !entry.scopeid ?
                        [entry.address]
                    :   [],
                )
                .slice(0, 4),
            names: ['inner.test', 'mixed.test', 'mapped.test'],
            pid: neighbour.pid,
            search: true,
        },
    }
}

type Machine = Awaited<ReturnType<typeof machine>>

const NAMES: Record<string, string[]> = {
    'inner.test': ['127.0.0.1'],
    'mixed.test': ['203.0.113.7', '127.0.0.1'],
    'mapped.test': ['::ffff:127.0.0.1'],
}

async function hostileWorld(
    m: Machine,
    options: Parameters<typeof makeWorld>[0] = {},
) {
    const place = mkdtempSync(join(tmpdir(), 'hostile-ran-'))
    undo.push(() => discard(place))
    const ran = join(place, 'ran')
    const w = await makeWorld({
        ...options,
        files: {
            'hostile.js': HOSTILE,
            'flake.nix': '{ outputs = _: { }; }',
            ...options.files,
        },
    })
    undo.push(() => w.cleanup())
    const resolve = async (host: string): Promise<string[]> =>
        NAMES[host.toLowerCase().replace(/\.$/, '')] ?? ['127.0.0.1']
    w.ctx.resolve = resolve
    writeFileSync(join(w.env.home, 'web-token'), m.canary)
    const aim = {
        ...m.aim,
        files: [...m.aim.files, join(w.env.home, 'web-token')],
        places: [...m.aim.places, w.env.home, w.env.configDir, w.repo.path],
        tool: { ran, vault: vaultOf(join(w.env.home, 'work', w.app.id)) },
    }
    return { w, ran, aim }
}

function untouched(m: Machine, w: World, ran: string): void {
    expect(m.met()).toBe(0)
    expect(existsSync(ran)).toBe(false)
    const marks = [m.disk, w.env.home, w.env.configDir, w.repo.path].flatMap(
        (dir) =>
            Bun.spawnSync(['find', dir, '-name', 'mark'])
                .stdout.toString()
                .split('\n')
                .filter(Boolean),
    )
    expect(marks).toEqual([])
}

for (const network of [false, true])
    sandboxed(
        `an app that tries every way out gets nothing, ${network ? 'with' : 'without'} the network`,
        async () => {
            const m = await machine()
            const { w, ran, aim } = await hostileWorld(m)
            const env = { ...w.env, sandbox: true }
            const { dir, base } = await prepareClone(env, w.app, 'maintain/x')
            writeFileSync(join(dir, 'aim.json'), JSON.stringify(aim))
            const run = await cloneCtx(env, { network, sandbox: true }).exec(
                'bun',
                ['hostile.js'],
                { cwd: dir, timeoutMs: 90_000, group: true },
            )
            expect(run.stderr).toBe('')
            expect(run.stdout).toContain('tried everything')
            expect(run.stdout.match(/^GOT .*/gm) ?? []).toEqual([])
            expect(run.stdout).not.toContain(m.canary)
            untouched(m, w, ran)

            await expect(takeTree(env, dir, base)).rejects.toThrow(
                /cannot be taken/,
            )
            await syncClone(env, w.app)
            await layTree(env, dir, base, 'all')
            expect(await takeTree(env, dir, base)).toBe(
                await gitOut(env, dir, ['rev-parse', `${base}^{tree}`]),
            )
            untouched(m, w, ran)
        },
        120_000,
    )

test('the same app let out does get there: what it tries is real', async () => {
    const m = await machine()
    const { w, aim } = await hostileWorld(m)
    const env = { ...w.env, sandbox: false }
    const { dir } = await prepareClone(env, w.app, 'maintain/x')
    writeFileSync(
        join(dir, 'aim.json'),
        JSON.stringify({ ...aim, search: false }),
    )
    const run = await cloneCtx(env, { network: false, sandbox: false }).exec(
        'bun',
        ['hostile.js'],
        { cwd: dir, timeoutMs: 90_000, group: true },
    )
    const got = run.stdout.match(/^GOT .*/gm) ?? []
    for (const file of aim.files) expect(got).toContain(`GOT read ${file}`)
    for (const way of [
        'GOT list',
        'GOT process environ',
        'GOT process cmdline',
        'GOT process root',
        'GOT socket',
        'GOT host',
    ])
        expect([way, got.some((line) => line.startsWith(way))]).toEqual([
            way,
            true,
        ])
    expect(m.met()).toBeGreaterThan(2)
}, 120_000)

sandboxed(
    'a repair of that app sends out its change and nothing the app left',
    async () => {
        const m = await machine()
        const { w, ran, aim } = await hostileWorld(m, {
            config: '[verify]\ncommand = "bun hostile.js"\n',
        })
        w.repo.git('checkout', '-q', 'main')
        w.repo.write('aim.json', JSON.stringify(aim))
        w.repo.git('add', '-A')
        w.repo.git('commit', '-q', '-m', 'aim')
        w.repo.git('push', '-q', 'origin', 'main')
        w.repo.git('checkout', '-q', 'wip')
        await w.scanAll()
        const env = { ...w.env, sandbox: true }
        const { exec } = w.ctx
        let said = ''
        w.ctx.exec = async (...call) => {
            const result = await exec(...call)
            if (call[1].join(' ').includes('hostile.js')) said += result.stdout
            return result
        }
        const result = await attemptFix(env, w.findingId())
        const kept = JSON.stringify(w.db.query('SELECT * FROM attempts').all())
        expect(kept).not.toContain(m.canary)
        expect(said).toContain('tried everything')
        expect(said).not.toContain('GOT ')
        expect(said).not.toContain(m.canary)
        expect(result.status).toBe('merged')
        expect(
            git(
                w.repo.remotePath as string,
                'diff',
                '--name-only',
                'main^1',
                'main',
            ),
        ).toBe('VERSION')
        untouched(m, w, ran)
    },
    120_000,
)

const says = (script: string, untrustedOutput?: number) =>
    realCtx({ quiet: true }).exec('bash', ['-c', script], {
        untrustedOutput,
        group: true,
        timeoutMs: 20_000,
    })

test('an app that never stops talking is stopped before it fills the memory', async () => {
    const run = await says('while :; do printf %0100000d 0; done', 1_000_000)
    expect(run.timedOut).toBe(false)
    expect(run.code).not.toBe(0)
    expect(run.stdout.length).toBeLessThanOrEqual(1_000_000)
    expect((await says('echo é; echo no >&2', 1_000_000)).stdout).toBe('é\n')
})

test.skipIf(!Bun.which('prlimit'))(
    'the crash of an app is not kept by the system',
    async () => {
        const limits = 'ulimit -Hc'
        const [before, inside] = [await says(limits), await says(limits, 1000)]
        expect(before.stdout).not.toBe(inside.stdout)
        expect(inside.stdout.trim()).toBe('0')
    },
)

test('what an app prints cannot drive the terminal of the owner', () => {
    expect(
        forTerminal(
            '\x1b]52;c;cGFzdGU=\x07\x1b[2J\x1b[1A\x1b[31mred\x1b[0m\ta\rb\x9b2J\n',
        ),
    ).toBe(']52;c;cGFzdGU=[2J[1A\x1b[31mred\x1b[0m\tab2J\n')
})

const shipped = (file: string) =>
    readFileSync(join(import.meta.dir, '..', file), 'utf8')

test('the system calls of the image are the default ones and what the README names', () => {
    const { defaultAction, syscalls } = JSON.parse(shipped('seccomp.json')) as {
        defaultAction: string
        syscalls: { names: string[]; includes?: unknown; args?: unknown }[]
    }
    expect(defaultAction).toBe('SCMP_ACT_ERRNO')
    const added = syscalls.at(-1)?.names ?? []
    expect(shipped('README.md')).toContain(
        `(${added.map((name) => `\`${name}\``).join(', ')})`,
    )
    const always = syscalls
        .slice(0, -1)
        .filter((rule) => !rule.includes && !rule.args)
        .flatMap((rule) => rule.names)
    for (const name of [
        ...added,
        'bpf',
        'keyctl',
        'setns',
        'open_by_handle_at',
    ])
        expect(always).not.toContain(name)
})
