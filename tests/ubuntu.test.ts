import { afterEach, expect, test } from 'bun:test'
import {
    mkdirSync,
    mkdtempSync,
    readFileSync,
    realpathSync,
    rmSync,
    symlinkSync,
    writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Home } from '../src/api/product.ts'
import { startServer } from '../src/api/server.ts'
import { type Ctx, realCtx } from '../src/core/ctx.ts'
import { openDb } from '../src/core/db.ts'
import { browserWanted } from '../src/fix/look.ts'
import { allowCommand } from '../src/fix/separation.ts'
import { holdDaemon, makeHome } from './kit.ts'
import { seedDb } from './seed.ts'
import { stubEngine } from './stub-engine.ts'

const fixture = (name: string): string =>
    join(import.meta.dir, 'fixtures/ubuntu', name)
const said = (name: string): string => readFileSync(fixture(name), 'utf8')

const cleanups: (() => unknown)[] = []
afterEach(async () => {
    for (const clean of cleanups.splice(0).toReversed()) await clean()
})

// Ubuntu 24.04 out of the box, until `allow` stands for the command having been pasted.
function ubuntu() {
    const real = realCtx({ quiet: true })
    let allowed = false
    let now = new Date('2026-03-10T12:00:00.000Z')
    const ctx: Ctx = {
        ...real,
        now: () => now,
        readFile: async (path) => {
            if (path.startsWith('/proc/sys/kernel/apparmor'))
                return said('apparmor_restrict_unprivileged_userns')
            if (/^\/(?:\.dockerenv|run\/\.|etc\/apparmor)/.test(path))
                return null
            return real.readFile(path)
        },
        exec: async (cmd, args, opts) => {
            if (cmd !== 'bwrap') return real.exec(cmd, args, opts)
            const works = allowed || args[0] === '--version'
            return {
                code: works ? 0 : 1,
                stdout: '',
                stderr: works ? '' : said('bwrap-refused.txt'),
                timedOut: false,
            }
        },
    }
    return {
        ctx,
        allow(): void {
            allowed = true
            now = new Date(now.getTime() + 61_000)
        },
    }
}

test('the home page gives Ubuntu its command, and goes on once it was run, without a restart', async () => {
    const home = makeHome()
    cleanups.push(() => home.cleanup())
    const state = home.env.MAINTAIN_HOME as string
    holdDaemon(state)
    const db = openDb(':memory:')
    seedDb(db, { apps: [{ id: 'recipes', name: 'TEST-recipes' }] })
    db.query("UPDATE apps SET focus = 'build'").run()
    const machine = ubuntu()
    const server = startServer({
        env: {
            db,
            ctx: machine.ctx,
            configDir: home.env.XDG_CONFIG_HOME as string,
            home: state,
            version: '1',
            engine: stubEngine(),
            detectors: [],
        },
        port: 0,
        host: '127.0.0.1',
        uiDir: null,
        token: null,
    })
    cleanups.push(() => server.stop(true))
    const headline = async () => {
        const response = await fetch(`http://127.0.0.1:${server.port}/api/home`)
        return ((await response.json()) as Home).status
    }

    const before = await headline()
    expect(before.head).toBe('No change can be made yet.')
    expect(before.command).toBe(await allowCommand(machine.ctx))

    machine.allow()
    const after = await headline()
    expect(after.command).toBeNull()
    expect(after.head).not.toBe(before.head)
})

// Bun.which reads the PATH a program starts with.
function browsers(dir: string): [string | null, string] {
    const look = join(import.meta.dir, '../src/fix/look.ts')
    const run = Bun.spawnSync(
        [
            process.execPath,
            '-e',
            `import { browserWanted, findBrowser } from ${JSON.stringify(look)}
console.log(JSON.stringify([findBrowser({}), browserWanted('ID=nixos')]))`,
        ],
        { env: { PATH: dir } },
    )
    return JSON.parse(run.stdout.toString()) as [string | null, string]
}

test('on Ubuntu the browser asked for is one that will be taken', () => {
    expect(browserWanted('NAME="Ubuntu"\nID=ubuntu\n')).toBe('Google Chrome')
})

test('Ubuntu’s snap Chromium is passed over for a browser that runs inside the sandbox', () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'ubuntu-path-')))
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
    const bin = join(dir, 'bin')
    mkdirSync(bin)
    const program = (name: string, text = '#!/bin/sh\n'): void =>
        writeFileSync(join(bin, name), text, { mode: 0o755 })

    expect(browsers(bin)).toEqual([null, 'Chrome or Chromium'])

    writeFileSync(join(dir, 'snapd'), '#!/bin/sh\n', { mode: 0o755 })
    symlinkSync(join(dir, 'snapd'), join(bin, 'chromium'))
    program('chromium-browser', said('chromium-browser'))
    expect(browsers(bin)).toEqual([null, 'Google Chrome'])

    program('google-chrome')
    expect(browsers(bin)[0]).toBe(join(bin, 'google-chrome'))
})
