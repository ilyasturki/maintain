import { spawnSync } from 'node:child_process'
import {
    existsSync,
    mkdirSync,
    mkdtempSync,
    rmSync,
    statSync,
    writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterAll, beforeAll, expect, test } from 'bun:test'
import { type Home, makeHome, makeRepo, seed } from './kit.ts'

const root = resolve(import.meta.dir, '..')
let dir: string
let binary: string

beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'maintain-built-'))
    binary = join(dir, 'maintain')
    if (!existsSync(join(root, 'ui/dist')))
        spawnSync('bun', ['run', 'build:ui'], { cwd: root })
    const build = spawnSync(
        'bun',
        [
            'build',
            '--compile',
            'src/cli.ts',
            '--asset',
            'ui/dist',
            '--outfile',
            binary,
        ],
        { cwd: root, encoding: 'utf8' },
    )
    if (build.status !== 0) throw new Error(build.stderr)
}, 240_000)
afterAll(() => rmSync(dir, { recursive: true, force: true }))

function run(home: Home, args: string[]): ReturnType<typeof spawnSync> {
    return spawnSync(binary, args, {
        env: { ...process.env, ...home.env },
        maxBuffer: 64 * 1024 * 1024,
    })
}

test('--json output of 1 MiB through a pipe arrives whole', () => {
    const home = makeHome()
    try {
        seed(home, {
            apps: [{ id: 'big' }],
            findings: [{ app: 'big', detail: 'x'.repeat(1024 * 1024) }],
        })
        const list = JSON.parse(
            run(home, ['findings', '--json']).stdout.toString(),
        ) as { findings: { id: string }[] }
        const shown = run(home, ['show', list.findings[0]!.id, '--json'])
        expect(shown.status).toBe(0)
        const text = shown.stdout.toString()
        expect(text.length).toBeGreaterThan(1024 * 1024)
        expect(JSON.parse(text).finding.detail).toHaveLength(1024 * 1024)
    } finally {
        home.cleanup()
    }
})

test('errors under --json are an error object on stdout with exit 1', () => {
    const home = makeHome()
    try {
        const result = run(home, ['show', 'nope', '--json'])
        expect(result.status).toBe(1)
        expect(JSON.parse(result.stdout.toString())).toHaveProperty('error')
        expect(run(home, ['bogus', '--json']).status).toBe(1)
    } finally {
        home.cleanup()
    }
})

test('a bare maintain prints help and exits 0; version prints the version', () => {
    const home = makeHome()
    try {
        const bare = run(home, [])
        expect(bare.status).toBe(0)
        expect(bare.stdout.toString()).toContain('Usage: maintain')
        const version = run(home, ['version'])
        expect(version.stdout.toString().trim()).toMatch(/^\d+\.\d+\.\d+/)
        expect(run(home, ['mode', '--help']).stdout.toString()).toContain(
            'Modes: propose, auto',
        )
    } finally {
        home.cleanup()
    }
})

test('init --yes from the built binary adds, scans and leaves the mode unchosen', () => {
    const home = makeHome()
    const repo = makeRepo({
        name: 'app-built',
        files: { 'package.json': '{}' },
    })
    try {
        const result = run(home, ['init', resolve(repo.path, '..'), '--yes'])
        expect(result.status).toBe(0)
        const out = result.stdout.toString()
        expect(out).toContain('1 added')
        expect(out).toMatch(/in auto, \d+ fix/)
        const apps = JSON.parse(
            run(home, ['apps', '--json']).stdout.toString(),
        ) as { apps: { mode: string | null }[] }
        expect(apps.apps.map((a) => a.mode)).toEqual([null])
    } finally {
        repo.cleanup()
        home.cleanup()
    }
}, 60_000)

test('the compiled program works for real unless told to stay dry', () => {
    const home = makeHome()
    try {
        seed(home, { apps: [{ id: 'shop' }] })
        const paused = (): boolean =>
            JSON.parse(run(home, ['status', '--json']).stdout.toString())
                .apps[0].paused
        const said = (...args: string[]): string =>
            run(home, args).stdout.toString()
        expect(said('pause', 'shop', '--dry-run')).toContain('dry run')
        expect(paused()).toBe(false)
        expect(said('pause', 'shop')).not.toContain('dry run')
        expect(paused()).toBe(true)

        const config = join(home.env.XDG_CONFIG_HOME as string, 'maintain')
        mkdirSync(config, { recursive: true })
        writeFileSync(join(config, 'config.toml'), '[daemon]\ndryRun = true\n')
        expect(said('resume', 'shop')).toContain('dry run')
        expect(paused()).toBe(true)
        const data = home.env.MAINTAIN_HOME as string
        const before = statSync(data).mtimeMs
        expect(said()).not.toContain('Usage:')
        expect(statSync(data).mtimeMs).toBe(before)
        expect(said('resume', 'shop', '--live')).not.toContain('dry run')
        expect(paused()).toBe(false)
    } finally {
        home.cleanup()
    }
})
