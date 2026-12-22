import { afterEach, expect, test } from 'bun:test'
import {
    chmodSync,
    existsSync,
    mkdirSync,
    mkdtempSync,
    statSync,
    symlinkSync,
    writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { realCtx } from '../src/core/ctx.ts'
import { discard } from '../src/core/discard.ts'
import { parseGlobalFull, parseRepoConfig } from '../src/core/policy.ts'
import { prepareClone } from '../src/fix/clone.ts'
import { prepareFlake } from '../src/fix/flake.ts'
import { cloneCtx, sandboxAvailable } from '../src/fix/sandbox.ts'
import { type World, makeWorld } from './fixkit.ts'

const sandboxed = test.skipIf(
    !existsSync('/nix/store')
        || !(await sandboxAvailable(realCtx({ quiet: true }))),
)

let world: World | null = null
const realPath = process.env.PATH
afterEach(() => {
    world?.cleanup()
    world = null
    process.env.PATH = realPath
})

const FAKE_NIX = `#!/bin/sh
if [ "$1" != print-dev-env ]; then
    [ -S /nix/var/nix/daemon-socket/socket ] && echo "the daemon is there"
    echo "http_proxy=$http_proxy"
    echo x > flake.lock
    git add --intent-to-add flake.lock && git ls-files flake.lock
    exit 0
fi
[ -e .git/config ] && exit 9
store="$HOME/.local/share/nix/root/nix/store/aaaa-TEST-tool"
mkdir -p "$store/bin"
printf '#!/bin/sh\\necho the tool of the flake\\n' > "$store/bin/TEST-tool"
chmod +x "$store/bin/TEST-tool"
echo '{"variables":{"PATH":{"type":"exported","value":"/nix/store/aaaa-TEST-tool/bin"},"FOO":{"type":"exported","value":"bar"},"HOME":{"type":"exported","value":"/homeless"},"hidden":{"type":"var","value":"x"}}}'
`

async function setup(globalConfig = '') {
    const bin = join(mkdtempSync(join(tmpdir(), 'flake-nix-')), 'bin')
    mkdirSync(bin)
    writeFileSync(join(bin, 'nix'), FAKE_NIX)
    chmodSync(join(bin, 'nix'), 0o755)
    process.env.PATH = `${bin}:${realPath}`
    world = await makeWorld({ files: { 'flake.nix': '{ }' }, globalConfig })
    world.env.sandbox = true
    const { dir } = await prepareClone(world.env, world.app, 'maintain/test')
    const { env, app } = world
    const inApp = (script: string) =>
        cloneCtx(env, { network: false, sandbox: true }).exec(
            'sh',
            ['-c', script],
            { cwd: dir },
        )
    return { env, app, dir, inApp }
}

const SHOW = 'TEST-tool; echo "FOO=$FOO hidden=$hidden"; echo "$HOME"'

sandboxed(
    'the tools of a flake reach the app only when the owner names the app',
    async () => {
        const w = await setup()
        await prepareFlake(w.env, w.app, w.dir, true)
        const without = await w.inApp(SHOW)
        expect(without.stdout).not.toContain('the tool of the flake')
        expect(without.stdout).toContain('FOO= hidden=')
        writeFileSync(
            join(w.env.configDir, 'config.toml'),
            `[fix]\nflakeApps = ["${w.app.id}"]\n`,
        )
        await prepareFlake(w.env, w.app, w.dir, true)
        const withTools = await w.inApp(SHOW)
        expect(withTools.stdout).toContain('the tool of the flake')
        expect(withTools.stdout).toContain('FOO=bar hidden=')
        expect(withTools.stdout).not.toContain('/homeless')
        const planted = await w.inApp(
            'echo x > /nix/store/aaaa-TEST-tool/bin/TEST-tool',
        )
        expect(planted.code).not.toBe(0)
        writeFileSync(join(w.env.configDir, 'config.toml'), '')
        expect((await w.inApp(SHOW)).stdout).not.toContain('FOO=bar')
        await prepareFlake(w.env, w.app, w.dir, true)
        expect((await w.inApp(SHOW)).stdout).not.toContain('FOO=bar')
    },
)

sandboxed(
    'nix itself runs beside the app, without its daemon and through the filter',
    async () => {
        const w = await setup()
        const run = await cloneCtx(w.env, {
            network: false,
            sandbox: true,
        }).exec('nix', ['build'], { cwd: w.dir })
        expect(run.stdout.trim().split('\n')).toEqual([
            'http_proxy=http://127.0.0.1:3128',
            'flake.lock',
        ])
        expect((await w.inApp('git ls-files')).stdout).not.toContain('lock')
    },
)

test('a folder that refuses to be emptied is thrown away all the same', () => {
    const dir = mkdtempSync(join(tmpdir(), 'discard-'))
    const kept = mkdtempSync(join(tmpdir(), 'discard-kept-'))
    mkdirSync(join(dir, 'store', 'deep'), { recursive: true })
    writeFileSync(join(dir, 'store', 'deep', 'file'), 'x')
    symlinkSync(kept, join(dir, 'store', 'link'))
    chmodSync(kept, 0o500)
    chmodSync(join(dir, 'store', 'deep'), 0o000)
    chmodSync(join(dir, 'store'), 0o500)
    discard(dir)
    expect(existsSync(dir)).toBe(false)
    expect(statSync(kept).mode & 0o777).toBe(0o500)
    discard(kept)
})

test('only the owner’s own settings can name an app for its flake', () => {
    expect(
        parseGlobalFull('config.toml', '[fix]\nflakeApps = ["shop"]\n')
            .flakeApps,
    ).toEqual(['shop'])
    expect(() =>
        parseGlobalFull('config.toml', '[fix]\nflakeApps = "shop"\n'),
    ).toThrow(/flakeApps/)
    expect(() =>
        parseRepoConfig('.maintain.toml', '[fix]\nflakeApps = ["shop"]\n'),
    ).toThrow(/flakeApps/)
})
