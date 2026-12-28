import { spawn } from 'node:child_process'
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { afterEach, expect, test } from 'bun:test'
import type { GitHub, Idle, Project } from '../src/api/product.ts'
import { TOKEN, fakeGithub, signed } from './fake-github.ts'
import { GIT_ENV, git, makeRepo } from './kit.ts'
import { until } from './stub-engine.ts'
import { layOut } from './world.ts'

const cleanups: (() => unknown)[] = []
afterEach(async () => {
    for (const clean of cleanups.splice(0).toReversed()) await clean()
})

const headers = { authorization: 'Bearer TEST-password', 'x-maintain': '1' }

test('the program connects by its App, looks when GitHub says so, and stays connected after a restart', async () => {
    const hub = fakeGithub()
    const api = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: hub.answer })
    const { home, state } = layOut({ running: false })
    const repo = makeRepo({ files: { 'README.md': 'TEST' } })
    cleanups.push(
        () => home.cleanup(),
        () => repo.cleanup(),
        () => api.stop(true),
    )
    git(home.path, 'clone', '-q', '--bare', repo.path, 'github/shop.git')
    // The copy keeps the address it came from, which only git's own rewriting allows.
    writeFileSync(
        join(home.path, 'bin/git'),
        `#!/bin/sh
case " $* " in
*' clone '*|*' fetch '*|*' ls-remote '*|*' push '*)
    exec '${Bun.which('git')}' -c 'url.${home.path}/github/.insteadOf=https://github.com/sam/' "$@" ;;
esac
exec '${Bun.which('git')}' "$@"
`,
        { mode: 0o755 },
    )
    appendFileSync(
        join(home.env.XDG_CONFIG_HOME as string, 'maintain/config.toml'),
        '[watchers]\nreview = false\n',
    )
    const calls = join(home.path, 'gh-calls')
    writeFileSync(calls, '')
    writeFileSync(
        join(home.path, 'bin/gh'),
        `#!/bin/sh
echo "$GH_TOKEN $*" >> '${calls}'
[ "$GH_TOKEN" = '${TOKEN}' ] || { echo 'please run: gh auth login' >&2; exit 4; }
case "$*" in
*actions/runs*) echo '{"workflow_runs":[]}' ;;
*search*) echo '{"items":[]}' ;;
*'repos/sam/shop'\\ *|*'repos/sam/shop') echo '{"private":true}' ;;
*) echo '[]' ;;
esac
`,
        { mode: 0o755 },
    )
    const asked = () => readFileSync(calls, 'utf8').split('\n').slice(0, -1)
    const looks = () =>
        asked().filter((line) => line.includes('repos/sam/shop/pulls')).length

    let base = ''
    let output = ''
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
                '3600',
            ],
            {
                env: {
                    ...process.env,
                    ...GIT_ENV,
                    ...home.env,
                    MAINTAIN_TOKEN: 'TEST-password',
                    MAINTAIN_GITHUB_API: api.url.origin,
                },
            },
        )
        const ended = new Promise((done) => child.on('exit', done))
        const from = output.length
        for (const stream of [child.stdout, child.stderr])
            stream.on('data', (chunk: Buffer) => {
                output += chunk.toString()
            })
        const stop = () => {
            child.kill('SIGTERM')
            return ended
        }
        cleanups.push(stop)
        const link = () => /Open (http\S+)/.exec(output.slice(from))?.[1]
        await until('it starts', () => Boolean(link()))
        base = new URL(link() as string).origin
        return stop
    }
    const read = async <T>(path: string): Promise<T> =>
        (await (await fetch(`${base}${path}`, { headers })).json()) as T
    const post = async <T>(path: string, body: unknown = {}): Promise<T> => {
        const response = await fetch(`${base}${path}`, {
            method: 'POST',
            headers,
            body: JSON.stringify(body),
        })
        const answer = await response.json()
        if (!response.ok) throw new Error(JSON.stringify(answer))
        return answer as T
    }

    let stop = await start()
    const form = await fetch(`${base}/github/setup`, { headers })
    const state1 = /new\?state=(\w+)/.exec(await form.text())?.[1]
    await fetch(`${base}/github/created?code=TEST-code&state=${state1}`)
    const { url } = await post<{ url: string }>('/api/github/connect')
    hub.installations = [{ id: 42, repositories: ['sam/shop'] }]
    const state2 = new URL(url).searchParams.get('state')
    await fetch(
        `${base}/github/connected?installation_id=42&setup_action=install&state=${state2}`,
    )
    expect(await read<GitHub>('/api/github')).toMatchObject({
        state: 'connected',
        through: 'app',
    })

    await post<Project>('/api/setup/start', {
        address: 'https://github.com/sam/shop',
        focus: 'fix',
    })
    await until('the first look', () => looks() > 0)
    expect(asked().every((line) => line.startsWith(`${TOKEN} `))).toBe(true)

    let pushes = 0
    const deliver = async () => {
        const body = JSON.stringify({
            // Each push moves the branch to another commit.
            after: String(++pushes),
            installation: { id: 42 },
            repository: { full_name: 'sam/shop' },
        })
        const answer = await fetch(`${base}/github/webhook`, {
            method: 'POST',
            headers: {
                'x-github-event': 'push',
                'x-hub-signature-256': signed(body),
            },
            body,
        })
        expect(answer.status).toBe(202)
    }
    const rested = () =>
        until('it rests', async () => {
            const { idle, nextWorkAt } = await read<Idle>('/api/idle')
            return idle && nextWorkAt !== null
        })
    await rested()
    const before = looks()
    await deliver()
    await until('the look GitHub asked for', () => looks() > before)
    await rested()

    const wakesIn = async () => {
        const { nextWorkAt } = await read<Idle>('/api/idle')
        return (Date.parse(nextWorkAt as string) - Date.now()) / 60_000
    }
    expect(await wakesIn()).toBeGreaterThan(60)

    await stop()
    stop = await start()
    expect((await read<GitHub>('/api/github')).state).toBe('connected')
    const again = looks()
    await deliver()
    await until('the look after the restart', () => looks() > again)
    await rested()
    expect(await wakesIn()).toBeGreaterThan(60)

    await stop()
    await rm(join(state, 'github-app.json'))
    await start()
    expect((await read<GitHub>('/api/github')).canConnect).toBe(false)
    expect(await wakesIn()).toBeLessThan(16)
    expect(output).not.toContain(TOKEN)
    expect(output).not.toContain('PRIVATE KEY')
}, 60_000)
