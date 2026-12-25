import {
    closeSync,
    constants,
    existsSync,
    fstatSync,
    lstatSync,
    readFileSync,
    readdirSync,
    realpathSync,
} from 'node:fs'
import { basename, dirname, isAbsolute, join } from 'node:path'
import { mkdirSync, openSync, renameSync, writeFileSync } from '../core/disk.ts'
import { syscallFilter } from './syscalls.ts'

type Source = Record<string, string | undefined>

export const holds = (dir: string, inner: string): boolean =>
    dir === inner || inner.startsWith(dir === '/' ? '/' : `${dir}/`)

const under = (prefix: string, names: string[]): string[] =>
    names.map((name) => join(prefix, name))

const PROGRAM_DIRS = [
    'bin',
    'sbin',
    'lib',
    'lib32',
    'lib64',
    'libx32',
    'libexec',
    'include',
    'share',
]
const ROOT_DIRS = ['bin', 'sbin', 'lib', 'lib32', 'lib64', 'libx32']

// The only folders of the machine a command sees. Never a parent of them: what is not named here is not there.
export const SYSTEM = [
    ...under('/usr', PROGRAM_DIRS),
    ...under('/usr/local', PROGRAM_DIRS),
    ...under('/', ROOT_DIRS),
    '/nix/store',
    '/run/current-system/sw',
    '/run/opengl-driver',
    ...under('/home/linuxbrew/.linuxbrew', [
        ...PROGRAM_DIRS,
        'Cellar',
        'opt',
        'etc/ca-certificates',
        'etc/openssl@3',
    ]),
]

const SETTINGS = [
    'alternatives',
    'ca-certificates',
    'chromium.d',
    'crypto-policies',
    'fonts',
    'ld.so.cache',
    'ld.so.conf',
    'ld.so.conf.d',
    'localtime',
    'mime.types',
    'os-release',
    'pki/ca-trust/extracted',
    'pki/tls/cert.pem',
    'pki/tls/certs',
    'pki/tls/openssl.cnf',
    'protocols',
    'services',
    'ssl/cert.pem',
    'ssl/certs',
    'ssl/openssl.cnf',
    'static',
    'zoneinfo',
].map((name) => `/etc/${name}`)

const LANGUAGE_SETTINGS = /^(?:java|php|python\d)/

const CERTIFICATES = ['SSL_CERT_FILE', 'NIX_SSL_CERT_FILE']

const TOOLCHAINS = new Set([
    'bun',
    'bunx',
    'bundle',
    'cargo',
    'composer',
    'corepack',
    'deno',
    'dotnet',
    'gem',
    'go',
    'gradle',
    'java',
    'javac',
    'just',
    'mvn',
    'nix',
    'node',
    'npm',
    'npx',
    'php',
    'pip',
    'pip3',
    'pnpm',
    'poetry',
    'pytest',
    'python',
    'python3',
    'ruby',
    'rustc',
    'rustup',
    'task',
    'uv',
    'uvx',
    'yarn',
])

const INSTALLED = ['bin', 'lib', 'lib64', 'libexec', 'include']
const JAVA_INSTALLED = ['conf', 'jmods', 'release']
const GO_INSTALLED = ['src', 'pkg', 'misc', 'api', 'VERSION', 'go.env']
const DOTNET_INSTALLED = ['dotnet', 'host', 'shared', 'sdk', 'packs']

const MANAGERS: [string, string, string[]][] = [
    ['VOLTA_HOME', '.volta', ['bin', 'tools']],
    [
        'ASDF_DATA_DIR',
        '.asdf',
        ['bin', 'lib', 'libexec', 'plugins', 'installs', 'shims'],
    ],
    [
        'PYENV_ROOT',
        '.pyenv',
        ['bin', 'libexec', 'plugins', 'shims', 'versions', 'version'],
    ],
    [
        'RBENV_ROOT',
        '.rbenv',
        ['bin', 'libexec', 'plugins', 'shims', 'versions', 'version'],
    ],
    ['RUSTUP_HOME', '.rustup', ['toolchains', 'settings.toml']],
]

function real(path: string): string | null {
    try {
        return realpathSync(path)
    } catch {
        return null
    }
}

function namesIn(dir: string): string[] {
    try {
        return readdirSync(dir)
    } catch {
        return []
    }
}

const inSystem = (path: string): boolean =>
    SYSTEM.some((dir) => holds(dir, path))

export type Tools = {
    show: string[]
    links: [target: string, at: string][]
    path: string
    env: Record<string, string>
}

// A program outside the system: what was installed with it, never the folder that holds it all.
function installed(file: string, home: string | undefined): string[] {
    const modules = file.indexOf('/node_modules/')
    if (modules > 0) {
        const parts = file.slice(modules + '/node_modules/'.length).split('/')
        const scoped = /^[@.]/.test(parts[0] as string)
        return [
            join(
                file.slice(0, modules),
                'node_modules',
                ...parts.slice(0, scoped ? 2 : 1),
            ),
        ]
    }
    const dir = dirname(file)
    if (basename(file) === 'dotnet') return under(dir, DOTNET_INSTALLED)
    const prefix = dirname(dir)
    const shared =
        home !== undefined
        && (holds(prefix, home) || prefix === join(home, '.local'))
    if (basename(dir) !== 'bin' || shared) return [file]
    return under(prefix, [
        ...INSTALLED,
        ...(existsSync(join(prefix, 'src/runtime')) ? GO_INSTALLED : []),
        ...(existsSync(join(prefix, 'jmods')) ? JAVA_INSTALLED : []),
    ])
}

// Chromium keeps its parts beside it, wherever it was unpacked.
const withParts = (browser: string): string =>
    existsSync(join(dirname(browser), 'resources.pak')) ?
        dirname(browser)
    :   browser

// Ubuntu 24.04's AppArmor rule for Chrome goes by its path, and cuts its network in the sandbox: it runs from another.
export function runFrom(browser: string): { chrome: string; binds: string[] } {
    const dir = withParts(browser)
    if (inSystem(browser) || dir === browser)
        return { chrome: browser, binds: [] }
    const shown = '/tmp/.maintain-browser'
    return {
        chrome: join(shown, basename(browser)),
        binds: ['--ro-bind-try', dir, shown],
    }
}

// mise starts every tool through one program that reads settings of the home: the tool itself is shown instead.
function behindMise(shims: string, name: string): string[] {
    const installs = join(dirname(shims), 'installs')
    return namesIn(installs)
        .map((tool) => real(join(installs, tool, 'latest/bin')))
        .filter(
            (dir) => dir !== null && existsSync(join(dir, name)),
        ) as string[]
}

export function toolsOn(
    source: Source,
    programs: readonly string[] = [],
): Tools {
    const home = source.HOME
    const show = new Set(
        programs
            .filter((program) => !inSystem(program))
            .map((program) => withParts(program)),
    )
    const links = new Map<string, string>()
    const path = new Set<string>()
    const env: Record<string, string> = {}
    const open = (dir: string): void => {
        const at = real(dir)
        if (at === null) return
        if (inSystem(dir)) return void path.add(dir)
        if (inSystem(at)) return void path.add(at)
        let useful = false
        for (const name of namesIn(at)) {
            const file = join(at, name)
            const target = real(file)
            if (target === null) continue
            if (inSystem(target)) links.set(file, target)
            else if (!TOOLCHAINS.has(name)) continue
            else if (basename(target) === 'mise')
                for (const tool of behindMise(at, name)) open(tool)
            else {
                for (const part of installed(target, home))
                    if (existsSync(part)) show.add(part)
                if (target !== file) links.set(file, target)
            }
            useful = true
        }
        if (useful) path.add(at)
    }
    for (const dir of (source.PATH ?? '').split(':'))
        if (isAbsolute(dir)) open(dir)
    for (const [name, usual, parts] of MANAGERS) {
        const dir = source[name] ?? (home && join(home, usual))
        const at = dir ? real(dir) : null
        if (at === null) continue
        const there = under(at, parts).filter((part) => existsSync(part))
        if (there.length === 0) continue
        for (const part of there) show.add(part)
        env[name] = at
    }
    const shown = [...show]
    const kept = shown.filter(
        (part) => !shown.some((other) => other !== part && holds(other, part)),
    )
    return {
        show: kept,
        links: [...links]
            .filter(([at]) => !kept.some((part) => holds(part, at)))
            .map(([at, target]) => [target, at]),
        path: [...path].join(':'),
        env,
    }
}

const bind = (from: string, to = from): string[] => ['--ro-bind-try', from, to]

export function systemBinds(source: Source): string[] {
    const settings = [
        ...SETTINGS,
        ...namesIn('/etc')
            .filter((name) => LANGUAGE_SETTINGS.test(name))
            .map((name) => `/etc/${name}`),
        ...CERTIFICATES.map((name) => source[name] ?? '').filter(
            (path) =>
                isAbsolute(path)
                && ![...SYSTEM, ...SETTINGS].some((dir) => holds(dir, path)),
        ),
    ]
    return [...SYSTEM, ...new Set(settings)].flatMap((path) => bind(path))
}

export function toolBinds(tools: Tools): string[] {
    return [
        ...tools.show.flatMap((path) => bind(path)),
        ...tools.links.flatMap(([target, at]) => ['--symlink', target, at]),
    ]
}

const ACCOUNT_FILES = (uid: number, gid: number): Record<string, string> => ({
    passwd: `app:x:${uid}:${gid}:app:/tmp:/bin/sh\nnobody:x:65534:65534:nobody:/:/bin/false\n`,
    group: `app:x:${gid}:\nnogroup:x:65534:\n`,
    hosts: '127.0.0.1 localhost\n::1 localhost\n',
    'nsswitch.conf':
        'passwd: files\ngroup: files\nhosts: files dns\nservices: files\nprotocols: files\n',
})

const FILTER = 'syscalls.bpf'
const written = new Set<string>()

function basicsDir(home: string): string {
    const dir = join(home, 'sandbox')
    if (written.has(dir) && existsSync(dir)) return dir
    mkdirSync(dir, { recursive: true })
    const files: Record<string, string | Uint8Array> = {
        ...ACCOUNT_FILES(
            process.getuid?.() ?? 1000,
            process.getgid?.() ?? 1000,
        ),
        [FILTER]: syscallFilter(process.arch) ?? new Uint8Array(),
    }
    for (const [name, content] of Object.entries(files)) {
        const making = join(dir, `.${name}.${process.pid}`)
        writeFileSync(making, content)
        renameSync(making, join(dir, name))
    }
    written.add(dir)
    return dir
}

export function basics(home: string): { binds: string[]; filter?: string } {
    const dir = basicsDir(home)
    return {
        binds: Object.keys(ACCOUNT_FILES(0, 0)).flatMap((name) => [
            '--ro-bind',
            join(dir, name),
            `/etc/${name}`,
        ]),
        ...(syscallFilter(process.arch) ? { filter: join(dir, FILTER) } : {}),
    }
}

export type Flake = { store: string; env: Record<string, string> }

const STORE = ['home', '.local', 'share', 'nix', 'root', 'nix', 'store']

// Only Nix writes in the scratch, for the app of this name: its commands see the store read-only.
export function flakePlace(home: string, dir: string) {
    const place = join(home, 'flakes', basename(dir))
    return { file: join(place, 'env.json'), scratch: join(place, 'nix') }
}

export function flakeOf(home: string, dir: string): Flake | null {
    const { file, scratch } = flakePlace(home, dir)
    if (!existsSync(file)) return null
    let store = scratch
    for (const part of STORE) {
        store = join(store, part)
        if (!lstatSync(store, { throwIfNoEntry: false })?.isDirectory())
            return null
    }
    return {
        store,
        env: JSON.parse(readFileSync(file, 'utf8')) as Record<string, string>,
    }
}

// A path the app's code could have made: a link, a pipe or a device there is not a file.
export function openMade(path: string): number | null {
    let fd: number
    try {
        fd = openSync(
            path,
            constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
        )
    } catch {
        return null
    }
    if (fstatSync(fd).isFile()) return fd
    closeSync(fd)
    return null
}
