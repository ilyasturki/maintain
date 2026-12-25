import { afterEach, expect, test } from 'bun:test'
import {
    chmodSync,
    mkdirSync,
    mkdtempSync,
    realpathSync,
    symlinkSync,
    writeFileSync,
} from 'node:fs'
import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { bwrapArgv } from '../src/fix/sandbox.ts'
import {
    SYSTEM,
    flakeOf,
    openMade,
    systemBinds,
    toolBinds,
    runFrom,
    toolsOn,
} from '../src/fix/view.ts'

let home = ''
afterEach(() => rm(home, { recursive: true, force: true }))

function plant(files: string[], links: Record<string, string> = {}): string {
    home = realpathSync(mkdtempSync(join(tmpdir(), 'view-home-')))
    for (const file of files) {
        mkdirSync(join(home, dirname(file)), { recursive: true })
        writeFileSync(join(home, file), '')
        chmodSync(join(home, file), 0o755)
    }
    for (const [at, target] of Object.entries(links)) {
        mkdirSync(join(home, dirname(at)), { recursive: true })
        symlinkSync(target, join(home, at))
    }
    return home
}

const seen = (path: string[]) => {
    const tools = toolsOn({
        HOME: home,
        PATH: path
            .map((dir) => (dir.startsWith('/') ? dir : join(home, dir)))
            .join(':'),
    })
    const short = (value: string) => value.replaceAll(`${home}/`, '')
    return {
        show: tools.show.map(short).toSorted(),
        links: tools.links.map(([target, at]) => [short(target), short(at)]),
        path: tools.path.split(':').map(short),
        env: Object.keys(tools.env),
    }
}

test('the sandbox starts from nothing: no parent of the home, the settings or the data of a program is ever shown', () => {
    plant(['.ssh/id'])
    const argv = [
        ...systemBinds({}),
        ...bwrapArgv('sh', ['-c', 'x'], {
            cwd: '/clone',
            scratch: '/clone.scratch',
            vault: '/clone.git',
            tools: toolsOn({ HOME: home, PATH: '/usr/bin' }),
        }),
    ]
    const shown = argv.flatMap((arg, at) =>
        /^--(?:ro-|dev-)?bind(?:-try)?$/.test(arg) ? [argv[at + 1]] : [],
    )
    for (const dir of [
        '/',
        '/home',
        '/etc',
        '/run',
        '/var',
        '/usr',
        '/usr/local',
        '/usr/local/etc',
        '/nix',
        '/nix/var',
        '/nix/var/nix/daemon-socket',
        '/opt',
        '/srv',
        '/data',
        home,
    ])
        expect(shown).not.toContain(dir)
    expect(SYSTEM.some((dir) => dir.startsWith('/nix/var'))).toBe(false)
    const text = argv.join(' ')
    expect(text).toContain('--unshare-net')
    expect(text).toContain('--cap-drop ALL')
    expect(text).toContain('--bind /clone /clone ')
    expect(text).toContain('--ro-bind /clone.git /clone/.git')
    expect(argv.slice(-4)).toEqual(['--', 'sh', '-c', 'x'])
})

test('a program installed in the home is shown with its libraries, and nothing beside it', () => {
    plant(
        [
            '.nvm/versions/node/v24/bin/node',
            '.nvm/versions/node/v24/lib/node_modules/npm/bin/npm-cli.js',
            '.nvm/versions/node/v24/etc/npmrc',
            '.bun/bin/bun',
            '.bun/install/global/secret',
            '.cargo/bin/cargo',
            '.cargo/credentials.toml',
            'scripts/deploy',
        ],
        {
            '.nvm/versions/node/v24/bin/npm':
                '../lib/node_modules/npm/bin/npm-cli.js',
        },
    )
    const { show, path } = seen([
        '.nvm/versions/node/v24/bin',
        '.bun/bin',
        '.cargo/bin',
        'scripts',
    ])
    expect(show).toEqual([
        '.bun/bin',
        '.cargo/bin',
        '.nvm/versions/node/v24/bin',
        '.nvm/versions/node/v24/lib',
    ])
    expect(path).toEqual([
        '.nvm/versions/node/v24/bin',
        '.bun/bin',
        '.cargo/bin',
    ])
})

test('from a folder shared with other programs only the toolchains are shown, one by one', () => {
    plant(
        [
            '.local/bin/uv',
            '.local/bin/my-secret-script',
            '.local/share/keyrings/login',
            '.local/share/fnm/node-versions/v24/installation/bin/node',
        ],
        {
            '.local/bin/node':
                '../share/fnm/node-versions/v24/installation/bin/node',
            '.local/bin/ls': '/bin/sh',
        },
    )
    const { show, links, path } = seen(['.local/bin'])
    expect(show).toEqual([
        '.local/bin/uv',
        '.local/share/fnm/node-versions/v24/installation/bin',
    ])
    expect(links).toContainEqual([
        '.local/share/fnm/node-versions/v24/installation/bin/node',
        '.local/bin/node',
    ])
    expect(links.some(([, at]) => at === '.local/bin/ls')).toBe(true)
    expect(path).toEqual(['.local/bin'])
})

test('a version manager is shown by the folders of its tools, never by its settings', () => {
    plant(
        [
            '.volta/bin/node',
            '.volta/tools/image/node/24/bin/node',
            '.volta/hooks.json',
            '.rustup/toolchains/stable/bin/cargo',
            '.rustup/settings.toml',
            '.rustup/other',
            '.local/bin/mise',
            '.local/share/mise/installs/node/24.0.0/bin/node',
        ],
        {
            '.local/share/mise/shims/node': '../../../bin/mise',
            '.local/share/mise/installs/node/latest': './24.0.0',
        },
    )
    const { show, path, env } = seen(['.volta/bin', '.local/share/mise/shims'])
    expect(show).toEqual([
        '.local/share/mise/installs/node/24.0.0/bin',
        '.rustup/settings.toml',
        '.rustup/toolchains',
        '.volta/bin',
        '.volta/tools',
    ])
    expect(path).toContain('.local/share/mise/installs/node/24.0.0/bin')
    expect(env).toEqual(['VOLTA_HOME', 'RUSTUP_HOME'])
})

test('a PATH entry that only leads into the system is swapped for where it leads', () => {
    plant([], { 'profile/bin': '/bin' })
    const { show, path } = seen(['profile/bin', '/bin', 'gone/bin'])
    expect(show).toEqual([])
    expect(path).toEqual([
        realpathSync('/bin') === '/bin' ? '/bin' : '/usr/bin',
        ...(realpathSync('/bin') === '/bin' ? [] : ['/bin']),
    ])
})

test('a browser outside the system is shown with its folder, never with the home', () => {
    plant(['chrome-dir/chrome', 'chrome-dir/resources.pak', 'loose-chrome'])
    const show = (program: string) =>
        toolsOn({ HOME: home, PATH: '' }, [join(home, program)]).show
    expect(show('loose-chrome')).toEqual([join(home, 'loose-chrome')])
    expect(show('chrome-dir/chrome')).toEqual([join(home, 'chrome-dir')])
})

test('a browser with its folder runs from another path than its own, where no rule tied to that one applies', () => {
    plant(['chrome-dir/chrome', 'chrome-dir/resources.pak', 'loose-chrome'])
    const moved = runFrom(join(home, 'chrome-dir/chrome'))
    expect(moved.chrome).not.toStartWith(home)
    expect(moved.binds).toEqual([
        '--ro-bind-try',
        join(home, 'chrome-dir'),
        dirname(moved.chrome),
    ])
    const loose = join(home, 'loose-chrome')
    expect(runFrom(loose)).toEqual({ chrome: loose, binds: [] })
    expect(runFrom('/usr/lib/chromium/chromium').binds).toEqual([])
})

test('a certificate file the owner names is shown alone', () => {
    plant(['certs/mine.pem', 'certs/mine.key'])
    const binds = systemBinds({ SSL_CERT_FILE: join(home, 'certs/mine.pem') })
    expect(binds).toContain(join(home, 'certs/mine.pem'))
    expect(binds).not.toContain(join(home, 'certs'))
})

test('a link, a pipe or a folder in place of a picture is not opened', () => {
    plant(['secret', 'picture.png'], { 'link.png': 'secret' })
    Bun.spawnSync(['mkfifo', join(home, 'pipe.png')])
    expect(openMade(join(home, 'link.png'))).toBeNull()
    expect(openMade(join(home, 'pipe.png'))).toBeNull()
    expect(openMade(home)).toBeNull()
    expect(openMade(join(home, 'gone.png'))).toBeNull()
    expect(openMade(join(home, 'picture.png'))).toBeNumber()
})

test('the tools prepared for an app are not taken from behind a link', () => {
    plant(['flakes/shop/env.json', 'elsewhere/store/x'])
    writeFileSync(join(home, 'flakes/shop/env.json'), '{"FOO":"bar"}')
    const nix = join(home, 'flakes/shop/nix/home/.local/share/nix')
    mkdirSync(nix, { recursive: true })
    symlinkSync(join(home, 'elsewhere'), join(nix, 'root'))
    expect(flakeOf(home, '/work/shop')).toBeNull()
})

test('no bind of a tool is wider than what holds the program', () => {
    plant(['bin/node', 'lib/private'])
    const binds = toolBinds(toolsOn({ HOME: home, PATH: join(home, 'bin') }))
    expect(binds).toEqual([
        '--ro-bind-try',
        join(home, 'bin/node'),
        join(home, 'bin/node'),
    ])
})
