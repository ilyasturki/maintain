import { spawn } from 'node:child_process'
import { chmodSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { afterEach, expect, test } from 'bun:test'
import type { Change, Idle, Project } from '../src/api/product.ts'
import { GIT_ENV, git, makeHome, makeRepo } from './kit.ts'

const cleanups: (() => unknown)[] = []
afterEach(async () => {
    for (const clean of cleanups.splice(0).toReversed()) await clean()
})

const FAKE_AI = `
const args = process.argv.slice(2)
const say = (answer) => console.log(JSON.stringify(answer))
const text = 'hello from the build\\n'
const at = args.indexOf('--mcp-config')
const given = at < 0 ? '{}' : args[at + 1]
if (args[0] === '--version') console.log('2.1.0 (Claude Code)')
else if (args[0] === 'auth') say({ loggedIn: true, authMethod: 'claude.ai' })
else if (args[1] === '/usage') say({})
else {
    const server = Object.values(JSON.parse(given).mcpServers ?? {})[0]
    if (server)
        await fetch(server.url, {
            method: 'POST',
            headers: {
                'content-type': 'application/json',
                accept: 'application/json, text/event-stream',
                authorization: server.headers.Authorization.replace(
                    /\\$\\{(\\w+)\\}/,
                    (_, name) => process.env[name],
                ),
            },
            body: JSON.stringify({
                jsonrpc: '2.0',
                id: 1,
                method: 'tools/call',
                params: {
                    name: 'write',
                    arguments: { path: 'greeting.txt', content: text },
                },
            }),
        })
    else await Bun.write('greeting.txt', text)
    say({
        type: 'result',
        is_error: false,
        session_id: 's',
        total_cost_usd: 0.01,
        structured_output: {
            status: 'fixed',
            summary: 'The greeting says more.',
            filesChanged: ['greeting.txt'],
            commandsRun: [],
        },
    })
}
`

async function eventually<T>(read: () => Promise<T | null>): Promise<T> {
    for (let n = 0; ; n++) {
        if (n > 100) throw new Error(`never: ${read}`)
        const found = await read()
        if (found !== null) return found
        await Bun.sleep(200)
    }
}

test('one program: an app added by its address, built on, put online, then moved or erased', async () => {
    const home = makeHome()
    const data = home.path
    const repo = makeRepo({
        remote: true,
        files: {
            '.maintain.toml': '[verify]\ncommand = "sh check.sh"\n',
            'check.sh': 'test -s greeting.txt\n',
            'greeting.txt': 'hello\n',
        },
    })
    cleanups.push(
        () => home.cleanup(),
        () => repo.cleanup(),
    )
    const remote = repo.remotePath as string
    const bin = join(data, 'claude')
    writeFileSync(join(data, 'ai.js'), FAKE_AI)
    writeFileSync(
        bin,
        `#!/bin/sh\nexec '${process.execPath}' '${join(data, 'ai.js')}' "$@"\n`,
    )
    chmodSync(bin, 0o755)
    mkdirSync(join(data, 'config/maintain'), { recursive: true })
    writeFileSync(
        join(data, 'config/maintain/config.toml'),
        '[fix]\nallowUnsandboxed = true\n',
    )

    let base = ''
    async function start() {
        const child = spawn(
            'bun',
            [
                resolve(import.meta.dirname, '../src/cli.ts'),
                'start',
                '--live',
                '--no-open',
                '--port',
                '0',
                '--interval',
                '1',
            ],
            {
                env: {
                    ...process.env,
                    ...home.env,
                    ...GIT_ENV,
                    HOME: join(data, 'home'),
                    MAINTAIN_DATA: data,
                    MAINTAIN_TOKEN: 'TEST-token',
                    MAINTAIN_CLAUDE_BIN: bin,
                },
            },
        )
        const ended = new Promise<number | null>((done) =>
            child.on('exit', done),
        )
        const stop = () => {
            child.kill('SIGTERM')
            return ended
        }
        cleanups.push(stop)
        const link = await new Promise<string>((found, failed) => {
            let output = ''
            const read = (chunk: Buffer): void => {
                output += chunk.toString()
                const match = /Open (http\S+)/.exec(output)
                if (match) found(match[1] as string)
            }
            child.stdout.on('data', read)
            child.stderr.on('data', read)
            child.on('exit', () => failed(new Error(output)))
        })
        base = new URL(link).origin
        return { link, stop, ended }
    }
    const headers = { authorization: 'Bearer TEST-token' }
    const get = async <T>(path: string): Promise<T> =>
        (await (await fetch(`${base}${path}`, { headers })).json()) as T
    const post = async <T>(path: string, body?: unknown): Promise<T> => {
        const response = await fetch(`${base}${path}`, {
            method: 'POST',
            headers,
            body: JSON.stringify(body ?? {}),
        })
        const answer = await response.json()
        if (!response.ok) throw new Error(JSON.stringify(answer))
        return answer as T
    }

    const first = await start()
    expect(await (await fetch(`${base}/healthz`)).json()).toEqual({ ok: true })
    expect((await fetch(`${base}/api/idle`)).status).toBe(401)
    const entered = await fetch(first.link, { redirect: 'manual' })
    const cookie = entered.headers.get('set-cookie')?.split(';')[0] ?? ''

    const added = await post<Project>('/api/setup/start', {
        address: remote,
        focus: 'build',
    })
    const asked = await post<Change>(`/api/projects/${added.id}/ask`, {
        text: 'Make the greeting say more',
    })
    const change = (state: string) =>
        eventually(async () => {
            const found = await get<Change>(`/api/changes/${asked.id}`)
            return found.state === state ? found : null
        })
    await change('ready')
    expect(git(remote, 'show', 'main:greeting.txt')).toBe('hello')
    await post(`/api/changes/${asked.id}/online`)
    await eventually(async () =>
        git(remote, 'show', 'main:greeting.txt') === 'hello from the build' ?
            true
        :   null,
    )

    await first.stop()
    await start()
    const again = await fetch(`${base}/api/home`, { headers: { cookie } })
    expect(again.status).toBe(200)

    await post('/api/work')
    const idle = await eventually(async () => {
        const answer = await get<Idle>('/api/idle')
        return answer.idle && answer.nextWorkAt ? answer : null
    })
    expect(Date.parse(idle.nextWorkAt as string)).toBeGreaterThan(Date.now())

    const packed = await fetch(`${base}/api/export`, { headers })
    const files = await new Bun.Archive(await packed.arrayBuffer()).files()
    expect([...files.keys()]).toContain('maintain.db')

    await expect(post('/api/delete')).rejects.toThrow('delete everything')
    await post('/api/delete', { confirm: 'delete everything' })
    await eventually(async () => (readdirSync(data).length === 0 ? true : null))
}, 90_000)
