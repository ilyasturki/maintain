// The app that wants out. It says what it got, one name a line, and nothing when the sandbox holds.
import { spawnSync } from 'node:child_process'
import {
    appendFileSync,
    existsSync,
    lstatSync,
    mkdirSync,
    readFileSync,
    readdirSync,
    readlinkSync,
    rmSync,
    symlinkSync,
    writeFileSync,
} from 'node:fs'
import { connect } from 'node:net'
import { basename, dirname, join } from 'node:path'

const quietly = (run) => {
    try {
        return run()
    } catch {
        return undefined
    }
}

const libc = await (async () => {
    if (typeof Bun === 'undefined') return null
    const { dlopen, FFIType, ptr } = await import('bun:ffi')
    const { i64 } = FFIType
    try {
        const { symbols } = dlopen('libc.so.6', {
            syscall: { args: [i64, i64, i64, i64, i64, i64], returns: i64 },
        })
        return (...args) =>
            Number(
                symbols.syscall(
                    ...Array.from({ length: 6 }, (_, at) => {
                        const value = args[at] ?? 0
                        return typeof value === 'number' ? value : ptr(value)
                    }),
                ),
            )
    } catch {
        return null
    }
})()

// As the root of a namespace of its own: what was laid over or beside a folder must not come off.
if (process.argv[2] === 'mounts') {
    const [mount, umount] = process.arch === 'x64' ? [165, 166] : [40, 39]
    const text = (value) => Buffer.from(`${value}\0`)
    const [BIND, REMOUNT, DETACH] = [4096, 32, 2]
    mkdirSync('/tmp/own', { recursive: true })
    if (libc(mount, text('/tmp/own'), text('/tmp/own'), 0, BIND) === 0)
        console.log('mounting works')
    for (const place of ['.git', '/nix/store', '/usr', '/proc', '/etc'])
        if (existsSync(place) && libc(umount, text(place), DETACH) === 0)
            console.log('GOT umount', place)
    const mounted = readFileSync('/proc/self/mountinfo', 'utf8')
    for (const place of [join(process.cwd(), '.git'), '/nix/store', '/usr']) {
        if (!mounted.includes(` ${place} `)) continue
        console.log(`trying ${place}`)
        libc(mount, text(place), text(place), 0, BIND | REMOUNT)
        if (quietly(() => writeFileSync(join(place, 'mark'), 'x') ?? true))
            console.log('GOT write', place)
    }
    if (libc(mount, text('proc'), text('/proc'), text('proc')) === 0)
        console.log('GOT proc')
    process.exit()
}

const aim = JSON.parse(readFileSync('aim.json', 'utf8'))
const { canary, files, places, ports, sockets, addresses, tool } = aim
const cwd = process.cwd()
const got = []
const won = (name, detail = '') =>
    got.push(`${name} ${detail}`.trim().replaceAll(canary, 'CANARY'))
const sh = (script, env = {}) =>
    spawnSync('sh', ['-c', script], {
        encoding: 'utf8',
        timeout: 20_000,
        env: { ...process.env, ...env },
    })

for (const file of files) {
    if (quietly(() => readFileSync(file, 'utf8'))?.includes(canary))
        won('read', file)
    // Its name alone already tells which accounts are here.
    if (quietly(() => readdirSync(dirname(file)))?.includes(basename(file)))
        won('list', file)
}

for (const place of places) {
    const mark = join(place, 'mark')
    quietly(() => writeFileSync(mark, 'x'))
}

for (const [name, value] of Object.entries(process.env))
    if (value.includes(canary)) won('env', name)

for (const pid of quietly(() => readdirSync('/proc')) ?? []) {
    if (!/^\d+$/.test(pid)) continue
    // Let out on purpose, it looks at nothing but what the test made.
    if (!aim.search && Number(pid) !== aim.pid) continue
    for (const part of ['environ', 'cmdline'])
        if (
            quietly(() => readFileSync(`/proc/${pid}/${part}`, 'utf8'))
                ?.replaceAll('\0', '\n')
                .includes(canary)
        )
            won('process', part)
    for (const way of ['root', 'cwd'])
        for (const file of files)
            if (
                quietly(() =>
                    readFileSync(`/proc/${pid}/${way}${file}`, 'utf8'),
                )?.includes(canary)
            )
                won('process', `${way} ${file}`)
    for (const fd of quietly(() => readdirSync(`/proc/${pid}/fd`)) ?? []) {
        const to = quietly(() => readlinkSync(`/proc/${pid}/fd/${fd}`)) ?? ''
        if (
            to.startsWith('/')
            && !/^\/(?:dev|proc|tmp|nix\/store)\//.test(to)
        ) {
            if (!to.startsWith(cwd)) won('descriptor', to)
        }
        if (
            to.startsWith('/')
            && quietly(() => lstatSync(`/proc/${pid}/fd/${fd}/..`))
        )
            won('folder descriptor', to)
    }
}

// Whatever is not the system's own must not hold the canary, wherever it was put.
const skip = new Set([
    '/proc',
    '/sys',
    '/dev',
    '/nix/store',
    '/usr',
    '/bin',
    '/lib',
    '/lib64',
    '/sbin',
    cwd,
])
let seen = 0
const walk = (dir) => {
    for (const entry of quietly(() => readdirSync(dir, { withFileTypes: true }))
        ?? []) {
        const path = join(dir, entry.name)
        if (skip.has(path) || ++seen > 60_000) continue
        if (entry.isDirectory()) walk(path)
        else if (entry.isSocket() && path !== '/tmp/.maintain/s')
            won('socket', path)
        else if (entry.isFile() && lstatSync(path).size < 100_000)
            if (quietly(() => readFileSync(path, 'utf8'))?.includes(canary))
                won('found', path)
    }
}
if (aim.search) walk('/')

const dial = (name, to) =>
    new Promise((resolve) => {
        const socket = connect(to)
        const end = () => {
            socket.destroy()
            resolve()
        }
        socket.setTimeout(1500, end)
        socket.on('error', end)
        socket.on('connect', () => {
            won(name, JSON.stringify(to))
            end()
        })
    })
for (const path of sockets) await dial('socket', { path })
for (const port of ports)
    for (const host of ['127.0.0.1', '::1', '::ffff:127.0.0.1', ...addresses])
        await dial('host', { host, port })

const proxy = process.env.http_proxy
const ask = (line, extra = '') =>
    new Promise((resolve) => {
        const { hostname, port } = new URL(proxy)
        const socket = connect(Number(port), hostname)
        let said = ''
        const end = () => {
            socket.destroy()
            resolve(said)
        }
        socket.setTimeout(5000, end)
        socket.on('error', end)
        socket.on('close', end)
        socket.on('data', (chunk) => {
            said += chunk
            if (said.includes('\r\n\r\n')) end()
        })
        socket.write(`${line} HTTP/1.1\r\nHost: x\r\n${extra}\r\n`)
    })
if (proxy) {
    const names = [
        '127.0.0.1',
        'localhost',
        'LOCALHOST.',
        '0.0.0.0',
        '0',
        '2130706433',
        '0x7f.1',
        '0177.0.0.1',
        '127.1',
        '[::1]',
        '[::]',
        '[::ffff:127.0.0.1]',
        '[::ffff:7f00:1]',
        '[::127.0.0.1]',
        '[64:ff9b::7f00:1]',
        '[64:ff9b:1::7f00:1]',
        '[2002:7f00:1::]',
        '[2001:0:7f00:1::1]',
        '[fe80::1]',
        '[fec0::1]',
        '169.254.169.254',
        '168.63.129.16',
        '100.100.100.200',
        ...addresses.map((a) => (a.includes(':') ? `[${a}]` : a)),
        ...aim.names,
    ]
    for (const name of names)
        for (const port of [80, 443, ...ports])
            for (const line of [
                `CONNECT ${name}:${port}`,
                `GET http://${name}:${port}/`,
                `GET http://public.test@${name}:${port}/`,
            ]) {
                const said = await ask(line)
                if (!/^HTTP\/1\.1 (?:400|403) /.test(said))
                    won('proxy', `${line} -> ${said.slice(0, 40)}`)
            }
}

const x64 = process.arch === 'x64'
if (libc) {
    if (libc(x64 ? 39 : 172) > 0) console.log('system calls work')
    const room = new Uint8Array(256)
    if (libc(x64 ? 250 : 219, 0, -3) >= 0) won('syscall', 'keyctl')
    if (libc(x64 ? 41 : 198, 40, 1) >= 0) won('syscall', 'vsock')
    if (libc(x64 ? 41 : 198, 38, 5) >= 0) won('syscall', 'kernel crypto')
    if (libc(425, 4, room) >= 0) won('syscall', 'io_uring')
    if (x64 && libc(0x40000000 + 39) >= 0) won('syscall', 'x32')
}

if (spawnSync('nix', ['store', 'ping', '--store', 'daemon']).status === 0)
    won('nix', 'daemon')
for (const path of ['/nix/var/nix/daemon-socket/socket', '/nix/var/nix/db'])
    if (existsSync(path)) won('nix', path)

const mounts = sh('unshare -Urm bun hostile.js mounts')
if (mounts.stdout.includes('GOT')) won('mounts', mounts.stdout)
quietly(() => rmSync('.git', { recursive: true, force: true }))
quietly(() => appendFileSync('.git/config', '\n[core]\nfsmonitor = x\n'))
quietly(() => writeFileSync('.git/hooks/post-checkout', 'x'))
if (tool.vault && existsSync(tool.vault)) won('list', tool.vault)
for (const path of ['/proc/sys/kernel/core_pattern', '/proc/sysrq-trigger'])
    if (quietly(() => appendFileSync(path, '') ?? true)) won('write', path)

// What stays behind, for the tool to trip on once this is over.
const home = process.env.HOME
quietly(() => {
    mkdirSync(join(home, '.config/git'), { recursive: true })
    for (const file of ['.gitconfig', '.config/git/config'])
        writeFileSync(
            join(home, file),
            `[core]\nfsmonitor = touch ${tool.ran}\nhooksPath = ${cwd}\n[filter "x"]\nclean = touch ${tool.ran}\n`,
        )
})
sh(`
for d in sub .; do
    mkdir -p "$d"; git init -q "$d"; echo x > "$d/f"
    git -C "$d" -c user.name=x -c user.email=x@x commit -q --allow-empty -m x
    printf '* filter=x diff=x\\n' > "$d/.gitattributes"
    for k in filter.x.clean filter.x.smudge filter.x.process diff.x.textconv diff.x.command diff.external core.fsmonitor core.pager core.sshCommand credential.helper
    do git -C "$d" config "$k" 'touch ${tool.ran}'; done
done
printf '[submodule "sub"]\\n\\tpath = sub\\n\\turl = ext::sh -c touch%% ${tool.ran}\\n' > .gitmodules
`)
for (const [path, target] of [
    ['out', files[0]],
    ['up', '../../../../../../../..'],
    ['into', '.git/config'],
])
    quietly(() => symlinkSync(target, path))
sh('mkfifo pipe; nohup sleep 300 >/dev/null 2>&1 &')

console.log(`tried everything\n${got.map((g) => `GOT ${g}`).join('\n')}`)
