import {
    existsSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    rmSync,
    symlinkSync,
    writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from 'bun:test'
import { realCtx } from '../src/core/ctx.ts'
import { runCli } from '../src/cli/run.ts'
import { summaryLine } from '../src/cli/init.ts'
import { stableExec, writeUnit } from '../src/cli/unit.ts'
import { type Home, cli, makeHome, makeRepo } from './kit.ts'

async function cliAsync(home: Home, args: string[]): Promise<string> {
    const proc = Bun.spawn(
        ['bun', join(import.meta.dir, '../src/cli.ts'), ...args, '--live'],
        {
            env: { ...process.env, ...home.env },
            stdout: 'pipe',
            stderr: 'pipe',
        },
    )
    const out = await new Response(proc.stdout).text()
    await proc.exited
    return out
}

function fleet(): { dir: string; home: Home; cleanup(): void } {
    const dir = mkdtempSync(join(tmpdir(), 'maintain-fleet-'))
    const repos = ['app-one', 'app-two'].map((name) =>
        makeRepo({
            name,
            parent: dir,
            files: { 'package.json': '{}' },
        }),
    )
    const home = makeHome()
    return {
        dir,
        home,
        cleanup: () => {
            home.cleanup()
            for (const repo of repos) repo.cleanup()
        },
    }
}

type Apps = { id: string; mode: string | null; tier: string }[]
const apps = (home: Home): Apps =>
    JSON.parse(cli(home, ['apps', '--json']).stdout).apps

test('the summary line says what each mode would do in plain words', () => {
    expect(
        summaryLine({
            mode: 'auto',
            alone: { 'deps/lockfile-drift': 4, 'deps/flake-input-stale': 2 },
            wait: 9,
            reportedOnly: 41,
        }),
    ).toBe(
        'in auto, 6 fixes would merge alone today (4 lockfile updates, 2 flake updates), 9 would wait for you, 41 findings are only reported',
    )
})

test('init --yes adds the repositories, scans, chooses no mode, and is safe to run twice', () => {
    const world = fleet()
    try {
        const first = cli(world.home, ['init', world.dir, '--yes'])
        expect(first.code).toBe(0)
        expect(first.stdout).toContain('2 added, 0 already known')
        expect(first.stdout).toMatch(/in auto, \d+ fixes? would merge alone/)
        expect(first.stdout).toContain('left unset')
        expect(first.stdout).toContain('maintain uninstall')
        expect(apps(world.home).map((a) => a.mode)).toEqual([null, null])
        const second = cli(world.home, ['init', world.dir, '--yes'])
        expect(second.stdout).toContain('0 added')
        expect(apps(world.home)).toHaveLength(2)
    } finally {
        world.cleanup()
    }
})

const modeLog = (home: Home): { actor: string; action: string }[] =>
    JSON.parse(cli(home, ['log', '--json', '--limit', '500']).stdout).events

test('init without a terminal sets no mode and says so, even when it is not told --yes', () => {
    const world = fleet()
    try {
        for (const args of [
            ['init', world.dir],
            ['init', world.dir, '--yes'],
        ]) {
            const result = cli(world.home, args)
            expect(result.code).toBe(0)
            expect(result.stdout).toContain('no mode chosen for 2 apps')
            expect(result.stdout).toContain('maintain mode')
        }
        expect(apps(world.home).map((a) => a.mode)).toEqual([null, null])
        expect(
            modeLog(world.home).filter((e) => e.action === 'mode_changed'),
        ).toEqual([])
    } finally {
        world.cleanup()
    }
})

test('init flags choose modes and the log says they came from a flag', () => {
    const world = fleet()
    try {
        const result = cli(world.home, [
            'init',
            world.dir,
            '--yes',
            '--mode-side',
            'auto',
            '--mode-prod',
            'propose',
            '--mode',
            'app-two=auto',
        ])
        expect(result.code).toBe(0)
        expect(result.stdout).not.toContain('no mode chosen')
        const modes = Object.fromEntries(
            apps(world.home).map((a) => [a.id, a.mode]),
        )
        expect(modes['app-two']).toBe('auto')
        expect(modes['app-one']).not.toBeNull()
        const log = cli(world.home, ['log']).stdout
        expect(log).toContain('you (flag)')
        expect(log).not.toContain('you (init prompt)')
        expect(
            cli(world.home, ['init', world.dir, '--mode-side', 'x']).code,
        ).toBe(2)
        expect(
            cli(world.home, ['init', world.dir, '--mode', 'nosuch=auto']).code,
        ).toBe(2)
    } finally {
        world.cleanup()
    }
})

test('Enter at every mode prompt leaves every mode unset', async () => {
    const world = fleet()
    try {
        const code = await runCli(['init', world.dir, '--live'], {
            env: { ...process.env, ...world.home.env },
            ctx: realCtx({ load: () => ({ load1: 0, cpus: 4 }) }),
            out: () => {},
            err: () => {},
            color: false,
            version: 'test',
            sourceDir: import.meta.dir,
            ask: async (_question, fallback) => fallback,
        })
        expect(code).toBe(0)
        expect(apps(world.home).map((a) => a.mode)).toEqual([null, null])
    } finally {
        world.cleanup()
    }
})

test('init asks, with no default mode, when someone is at the keyboard', async () => {
    const world = fleet()
    try {
        const questions: string[] = []
        const out: string[] = []
        const code = await runCli(['init', world.dir, '--live'], {
            env: { ...process.env, ...world.home.env },
            ctx: realCtx({ load: () => ({ load1: 0, cpus: 4 }) }),
            out: (t) => out.push(t),
            err: () => {},
            color: false,
            version: 'test',
            sourceDir: import.meta.dir,
            ask: async (question, fallback) => {
                questions.push(question)
                if (question.startsWith('Mode for')) return 'propose'
                return fallback
            },
        })
        expect(code).toBe(0)
        expect(questions.some((q) => q.startsWith('Add which?'))).toBe(true)
        expect(apps(world.home).map((a) => a.mode)).toEqual([
            'propose',
            'propose',
        ])
        expect(cli(world.home, ['log']).stdout).toContain('you (init prompt)')
    } finally {
        world.cleanup()
    }
})

test('init saves a notification channel only after the test push went through', async () => {
    const world = fleet()
    const received: unknown[] = []
    const server = Bun.serve({
        port: 0,
        async fetch(request) {
            received.push(await request.json())
            return new Response('ok')
        },
    })
    try {
        const result = await cliAsync(world.home, [
            'init',
            world.dir,
            '--yes',
            '--ntfy',
            `http://127.0.0.1:${server.port}/my-topic`,
        ])
        expect(result).toContain('saved to config.toml')
        expect(received).toHaveLength(1)
        expect(received[0]).toMatchObject({ topic: 'my-topic' })
        const config = readFileSync(
            join(
                world.home.env.XDG_CONFIG_HOME as string,
                'maintain/config.toml',
            ),
            'utf8',
        )
        expect(config).toContain('topic = "my-topic"')
        const again = cli(world.home, ['init', world.dir, '--yes'])
        expect(again.stdout).toContain('already set')
    } finally {
        await server.stop(true)
        world.cleanup()
    }
})

const configFile = (home: Home): string =>
    join(home.env.XDG_CONFIG_HOME as string, 'maintain/config.toml')

test('init puts the web address inside the [web] table that already exists and refuses an address that is not one', () => {
    const world = fleet()
    try {
        mkdirSync(join(world.home.env.XDG_CONFIG_HOME as string, 'maintain'), {
            recursive: true,
        })
        writeFileSync(configFile(world.home), '[web]\ntoken = "/run/t"\n')
        const bad = cli(world.home, [
            'init',
            world.dir,
            '--yes',
            '--web-url',
            'javascript:alert(1)',
        ])
        expect(bad.stdout).toContain('not a web address')
        expect(readFileSync(configFile(world.home), 'utf8')).toBe(
            '[web]\ntoken = "/run/t"\n',
        )
        const ok = cli(world.home, [
            'init',
            world.dir,
            '--yes',
            '--web-url',
            'https://m.example.com/',
        ])
        expect(ok.code).toBe(0)
        const text = readFileSync(configFile(world.home), 'utf8')
        expect(text.match(/^\[web\]/gm)).toHaveLength(1)
        expect(Bun.TOML.parse(text)).toEqual({
            web: { token: '/run/t', baseUrl: 'https://m.example.com' },
        })
    } finally {
        world.cleanup()
    }
})

test('a failing test push saves nothing', () => {
    const world = fleet()
    try {
        const result = cli(world.home, [
            'init',
            world.dir,
            '--yes',
            '--webhook',
            'http://127.0.0.1:9/hook',
        ])
        expect(result.stdout).toContain('the test push failed')
        expect(
            existsSync(
                join(
                    world.home.env.XDG_CONFIG_HOME as string,
                    'maintain/config.toml',
                ),
            ),
        ).toBe(false)
    } finally {
        world.cleanup()
    }
})

test('init --dir writes the unit and uninstall removes it, keeps the state, and --data --yes deletes it', () => {
    const world = fleet()
    try {
        const units = join(world.home.path, 'units')
        const result = cli(world.home, [
            'init',
            world.dir,
            '--yes',
            '--dir',
            units,
        ])
        expect(result.stdout).toContain('systemctl --user enable --now')
        expect(existsSync(join(units, 'maintain.service'))).toBe(true)
        const removed = cli(world.home, ['uninstall', '--dir', units])
        expect(removed.stdout).toContain('removed')
        expect(removed.stdout).toContain('your repositories were never touched')
        expect(existsSync(join(units, 'maintain.service'))).toBe(false)
        expect(existsSync(world.home.env.MAINTAIN_HOME as string)).toBe(true)
        cli(world.home, ['uninstall', '--dir', units, '--data', '--yes'])
        expect(existsSync(world.home.env.MAINTAIN_HOME as string)).toBe(false)
    } finally {
        world.cleanup()
    }
})

test('the unit gets a PATH from the tools found, carries the home and config dirs, and points at the stable path', () => {
    const dir = mkdtempSync(join(tmpdir(), 'maintain-unit-'))
    try {
        const found: Record<string, string> = {
            git: '/nix/store/aaa-git/bin/git',
            gh: '/nix/store/bbb-gh/bin/gh',
            claude: '/home/me/.local/bin/claude',
            sh: '/run/current-system/sw/bin/sh',
        }
        const io = {
            env: {
                PATH: '/a:/b:/c',
                MAINTAIN_HOME: '/data/maintain',
                XDG_CONFIG_HOME: '/data/config',
                CLAUDE_CONFIG_DIR: '/data/claude',
                HOME: '/home/me',
            },
            ctx: realCtx(),
            out: () => {},
            err: () => {},
            color: false,
            version: 'test',
            sourceDir: '/$bunfs/root',
            execPath: process.execPath,
            which: (tool: string) => found[tool] ?? null,
        }
        const { file } = writeUnit(io, dir)
        const text = readFileSync(file, 'utf8')
        expect(text).toContain(
            'Environment="PATH=/nix/store/aaa-git/bin:/nix/store/bbb-gh/bin:/home/me/.local/bin:/run/current-system/sw/bin"',
        )
        expect(text).not.toContain('/a:/b')
        expect(text).toContain('Environment="MAINTAIN_HOME=/data/maintain"')
        expect(text).toContain('Environment="XDG_CONFIG_HOME=/data/config"')
        expect(text).toContain('Environment="CLAUDE_CONFIG_DIR=/data/claude"')
        expect(text).toContain(`ExecStart=${process.execPath} start`)
        const link = join(dir, 'maintain')
        symlinkSync(process.execPath, link)
        const stable = writeUnit(
            {
                ...io,
                which: (tool) => (tool === 'maintain' ? link : null),
                execPath: process.execPath,
            },
            dir,
        )
        expect(readFileSync(stable.file, 'utf8')).toContain(
            `ExecStart=${process.execPath} start`,
        )
        expect(stableExec({ ...io, which: () => link }, process.execPath)).toBe(
            link,
        )
    } finally {
        rmSync(dir, { recursive: true, force: true })
    }
})
