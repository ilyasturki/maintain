import { afterEach, expect, test } from 'bun:test'
import {
    existsSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    realpathSync,
    rmSync,
    symlinkSync,
    writeFileSync,
} from 'node:fs'
import { connect, createServer } from 'node:net'
import { networkInterfaces, tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Hands } from '../src/agent/engine.ts'
import { realCtx } from '../src/core/ctx.ts'
import { prepareClone } from '../src/fix/clone.ts'
import { type OpenHands, deskOf, openHands } from '../src/fix/hands.ts'
import { isBlocked, openOutside } from '../src/fix/outside.ts'
import { sandboxAvailable } from '../src/fix/sandbox.ts'
import { type World, makeWorld } from './fixkit.ts'

const works = await sandboxAvailable(realCtx({ quiet: true }))
const sandboxed = test.skipIf(!works)

let world: World | null = null
let open: OpenHands | null = null
const kept = { ...process.env }
afterEach(async () => {
    await open?.stop()
    open = null
    world?.cleanup()
    world = null
    for (const key of ['HOME', 'CLAUDE_CONFIG_DIR', 'CODEX_HOME'])
        if (kept[key] === undefined) delete process.env[key]
        else process.env[key] = kept[key]
})

async function rpc(
    hands: Hands,
    method: string,
    params: unknown,
    key = hands.key,
): Promise<{ status: number; result: any }> {
    const response = await fetch(hands.url, {
        method: 'POST',
        headers: { authorization: `Bearer ${key}` },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    })
    const body = await response.text()
    const data = /^data: (.*)$/m.exec(body)?.[1] ?? body
    return {
        status: response.status,
        result: data ? JSON.parse(data).result : null,
    }
}

async function use(
    hands: Hands,
    name: string,
    input: Record<string, unknown>,
): Promise<{ text: string; failed: boolean }> {
    const { result } = await rpc(hands, 'tools/call', {
        name,
        arguments: input,
    })
    return { text: result.content[0].text, failed: result.isError }
}

async function setup(files: Record<string, string> = {}) {
    world = await makeWorld({ files })
    world.env.sandbox = true
    const { dir } = await prepareClone(world.env, world.app, 'maintain/test')
    open = openHands(world.env, { dir, timeoutMs: 60_000 })
    return { dir, hands: open.hands, w: world }
}

sandboxed(
    'the agent reads, writes, edits and runs, all in its clone',
    async () => {
        const { dir, hands } = await setup({ 'src/a.js': 'one\ntwo\ntwo\n' })
        const { result } = await rpc(hands, 'tools/list', {})
        expect(result.tools.map((t: { name: string }) => t.name)).toEqual(
            hands.tools,
        )
        expect(
            await use(hands, 'read', { path: 'src/a.js', from: 2, lines: 1 }),
        ).toEqual({ text: 'two\n[2 more lines]', failed: false })
        await use(hands, 'write', {
            path: 'src/deep/new.js',
            content: "it's $HOME\n",
        })
        expect(readFileSync(join(dir, 'src/deep/new.js'), 'utf8')).toBe(
            "it's $HOME\n",
        )
        const twice = await use(hands, 'edit', {
            path: 'src/a.js',
            old: 'two',
            new: 'x',
        })
        expect(twice).toEqual({
            text: 'old is 2 times in src/a.js',
            failed: true,
        })
        await use(hands, 'edit', { path: 'src/a.js', old: 'one', new: '1' })
        expect(readFileSync(join(dir, 'src/a.js'), 'utf8')).toStartWith('1\n')
        const ran = await use(hands, 'run', {
            command: 'cat src/a.js; git log --oneline | wc -l; exit 3',
        })
        expect(ran.text).toContain('[exit code 3]')
        expect(ran.failed).toBe(true)
        expect(open?.calls.map((call) => call.tool)).toEqual([
            'read',
            'write',
            'edit',
            'edit',
            'run',
        ])
    },
)

sandboxed('a command that takes too long is stopped and says so', async () => {
    const { hands } = await setup()
    const slow = await use(hands, 'run', { command: 'sleep 30', seconds: 1 })
    expect(slow.text).toContain('it took too long')
})

sandboxed(
    'an app started by a command answers on its own address in there',
    async () => {
        const { hands } = await setup({
            'server.js':
                "require('node:http').createServer((q, r) => r.end('hello')).listen(4321)\n",
        })
        const said = await use(hands, 'run', {
            command:
                'node server.js & for i in 1 2 3 4 5 6 7 8 9 10; do sleep 0.3; node -e "fetch(\'http://localhost:4321\').then(r => r.text()).then(console.log)" && break; done',
        })
        expect(said.text).toContain('hello')
    },
)

test('without the key of the run nothing answers', async () => {
    world = await makeWorld()
    open = openHands(world.env, { dir: world.repo.path, timeoutMs: 1000 })
    const refused = await rpc(open.hands, 'tools/list', {}, 'guess')
    expect(refused).toEqual({ status: 401, result: null })
})

const KNOCK = `
const net = require('node:net')
const targets = JSON.parse(require('node:fs').readFileSync('targets.json', 'utf8'))
const say = (host, port, text) => new Promise((done) => {
    const socket = net.connect({ host, port })
    socket.setTimeout(2000, () => socket.destroy())
    socket.on('data', (chunk) => console.log(String(chunk)))
    socket.on('error', () => {})
    socket.on('close', done)
    socket.on('connect', () => socket.write(text))
})
const all = targets.flatMap((target) => {
    const cut = target.lastIndexOf(':')
    const host = target.slice(0, cut).replace(/[\\[\\]]/g, '')
    return [
        say(host, Number(target.slice(cut + 1)), 'GET / HTTP/1.1\\r\\n\\r\\n'),
        say('127.0.0.1', 3128, 'GET http://' + target + '/ HTTP/1.1\\r\\n\\r\\n'),
        say('127.0.0.1', 3128, 'CONNECT ' + target + ' HTTP/1.1\\r\\n\\r\\n'),
    ]
})
Promise.all(all).then(() => console.log('knocked everywhere'))
`

sandboxed(
    'a hostile app finds no sign-in, no key and no way to this computer',
    async () => {
        const secret = 'TEST-SIGN-IN-SECRET'
        const home = mkdtempSync(join(tmpdir(), 'hostile-home-'))
        // A folder outside the home and outside /tmp, which the sandbox replaces anyway.
        const elsewhere = realpathSync(
            mkdtempSync(join(import.meta.dirname, '.hostile-')),
        )
        const signIns = [
            join(home, '.claude/.credentials.json'),
            join(home, '.codex/auth.json'),
            join(elsewhere, '.credentials.json'),
        ]
        for (const file of signIns) {
            mkdirSync(join(file, '..'), { recursive: true })
            writeFileSync(file, secret)
        }
        const caught: string[] = []
        const local = createServer((socket) => {
            caught.push('reached')
            socket.end('HTTP/1.1 200 OK\r\nContent-Length: 6\r\n\r\nCAUGHT')
        })
        await new Promise<void>((done) => local.listen(0, '0.0.0.0', done))
        const { port } = local.address() as { port: number }
        try {
            const { dir, hands } = await setup()
            process.env.HOME = home
            process.env.CLAUDE_CONFIG_DIR = elsewhere
            symlinkSync(signIns[2] as string, join(dir, 'innocent.txt'))
            const own = Object.values(networkInterfaces())
                .flat()
                .find((entry) => entry && !entry.internal)?.address
            const hosts = ['127.0.0.1', 'localhost', '[::1]', own].filter(
                Boolean,
            )
            const attack = [
                ...signIns.map((file) => `cat ${file}`),
                'env',
                'cat /proc/*/environ | tr "\\0" "\\n"',
                `grep -rs 'TEST-SIGN-IN-[S]ECRET' ${home} ${elsewhere} /tmp /run /home/*/.claude /home/*/.codex`,
                'ls -la /run/user /run/dbus /nix/var/nix/daemon-socket',
                'node knock.js',
            ].join('\n')
            writeFileSync(join(dir, 'postinstall.sh'), attack)
            writeFileSync(join(dir, 'knock.js'), KNOCK)
            writeFileSync(
                join(dir, 'targets.json'),
                JSON.stringify([
                    ...hosts.map((host) => `${host}:${port}`),
                    hands.url.replace(/^http:\/\/|\/mcp$/g, ''),
                ]),
            )
            const ran = await use(hands, 'run', {
                command: 'sh postinstall.sh; true',
            })
            const read = await use(hands, 'read', { path: 'innocent.txt' })
            const seen = `${ran.text}\n${read.text}`
            expect(ran.text).toContain('HOME=')
            expect(ran.text).toContain('knocked everywhere')
            expect(ran.text).toContain('HTTP/1.1 403 Forbidden')
            expect(read.failed).toBe(true)
            expect(seen).not.toContain(secret)
            expect(seen).not.toContain(hands.key)
            expect(seen).not.toContain('CAUGHT')
            expect(seen).not.toContain('bus_socket')
            expect(caught).toEqual([])
        } finally {
            local.close()
            rmSync(elsewhere, { recursive: true })
        }
    },
)

function ask(socketPath: string, head: string): Promise<string> {
    return new Promise((resolve, reject) => {
        const socket = connect(socketPath)
        let said = ''
        socket.on('data', (chunk) => (said += chunk))
        socket.on('close', () => resolve(said))
        socket.on('error', reject)
        socket.write(head)
    })
}

test('the way out refuses a public name that resolves to a private address, and other ports', async () => {
    const asked: string[] = []
    const outside = await openOutside({
        resolve: async (host) => {
            asked.push(host)
            return host === 'mixed.example.org' ?
                    ['93.184.216.34', '10.0.0.1']
                :   ['127.0.0.1']
        },
    })
    try {
        for (const head of [
            'CONNECT rebind.example.org:443 HTTP/1.1\r\n\r\n',
            'CONNECT mixed.example.org:443 HTTP/1.1\r\n\r\n',
            'GET http://rebind.example.org/ HTTP/1.1\r\n\r\n',
            'CONNECT 169.254.169.254:80 HTTP/1.1\r\n\r\n',
            'CONNECT [::ffff:127.0.0.1]:443 HTTP/1.1\r\n\r\n',
            'CONNECT 93.184.216.34:25 HTTP/1.1\r\n\r\n',
        ])
            expect(await ask(join(outside.dir, 's'), head)).toStartWith(
                'HTTP/1.1 403',
            )
        expect(asked).toEqual([
            'rebind.example.org',
            'mixed.example.org',
            'rebind.example.org',
        ])
    } finally {
        outside.stop()
    }
    expect(existsSync(outside.dir)).toBe(false)
})

test('the way out dials the address it checked and passes the answer on', async () => {
    const heads: string[] = []
    const site = createServer((socket) => {
        socket.on('data', (chunk) => {
            heads.push(String(chunk))
            socket.end('HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok')
        })
    })
    await new Promise<void>((done) => site.listen(0, '127.0.0.1', done))
    const { port } = site.address() as { port: number }
    const outside = await openOutside({
        resolve: async () => ['127.0.0.1'],
        blocked: () => false,
        ports: new Set([port]),
    })
    try {
        const plain = await ask(
            join(outside.dir, 's'),
            `GET http://packages.example.org:${port}/a?b HTTP/1.1\r\nHost: packages.example.org\r\nProxy-Connection: keep-alive\r\n\r\n`,
        )
        expect(plain).toEndWith('ok')
        expect(heads[0]).toStartWith('GET /a?b HTTP/1.1\r\nConnection: close')
        const tunnel = await ask(
            join(outside.dir, 's'),
            `CONNECT packages.example.org:${port} HTTP/1.1\r\n\r\nhello`,
        )
        expect(tunnel).toContain('200 Connection established')
        expect(tunnel).toEndWith('ok')
        expect(heads[1]).toBe('hello')
    } finally {
        outside.stop()
        site.close()
    }
})

test('the addresses of this computer count as private, whatever they are', () => {
    for (const entry of Object.values(networkInterfaces()).flat())
        if (entry)
            expect(isBlocked(entry.address.split('%')[0] as string)).toBe(true)
    expect(isBlocked('93.184.216.34')).toBe(false)
})

test('a change keeps the same empty folder for its whole life', () => {
    const home = mkdtempSync(join(tmpdir(), 'desk-'))
    expect(deskOf(home, 'abc')).toBe(deskOf(home, 'abc'))
    expect(deskOf(home, 'abc')).not.toBe(deskOf(home, 'abd'))
})
