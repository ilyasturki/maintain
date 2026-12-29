import {
    BlockList,
    type Server,
    type Socket,
    connect,
    createServer,
    isIP,
    isIPv6,
} from 'node:net'
import { networkInterfaces, tmpdir } from 'node:os'
import { join } from 'node:path'
import { mkdtempSync, rmSync, writeFileSync } from '../core/disk.ts'
import type { Ctx } from '../core/ctx.ts'
import { isPrivateHost } from '../detectors/prod/net.ts'
import inner from './inner.txt' with { type: 'text' }
import look from './look.txt' with { type: 'text' }
import open from './open.txt' with { type: 'text' }
import read from './read.txt' with { type: 'text' }
import trial from './trial.txt' with { type: 'text' }

const PORTS = new Set([80, 443])
const HEAD_LIMIT = 64 * 1024
const CONNECT_MS = 20_000

export const INSIDE_PORT = 3128
export const INSIDE_DIR = '/tmp/.maintain'

export type Outside = { dir: string; stop(): void }

function ownNetworks(): BlockList {
    const list = new BlockList()
    for (const entry of Object.values(networkInterfaces()).flat()) {
        if (!entry?.cidr) continue
        const family = entry.family === 'IPv6' ? 'ipv6' : 'ipv4'
        list.addSubnet(
            entry.address.split('%')[0] as string,
            Number(entry.cidr.split('/')[1]),
            family,
        )
    }
    return list
}

export function isBlocked(address: string): boolean {
    return (
        isPrivateHost(address)
        || ownNetworks().check(address, isIPv6(address) ? 'ipv6' : 'ipv4')
    )
}

type Target = { host: string; port: number; first: string }

function targetOf(head: string): Target | null {
    const [line = '', ...headers] = head.split('\r\n')
    const [method = '', url = '', version = ''] = line.split(' ')
    try {
        if (method === 'CONNECT') {
            const { hostname, port } = new URL(`https://${url}`)
            return { host: hostname, port: Number(port || 443), first: '' }
        }
        const { protocol, hostname, port, pathname, search } = new URL(url)
        if (protocol !== 'http:') return null
        const kept = headers.filter(
            (header) => !/^(proxy-)?connection:|^proxy-auth/i.test(header),
        )
        return {
            host: hostname,
            port: Number(port || 80),
            first: [
                `${method} ${pathname}${search} ${version}`,
                'Connection: close',
                ...kept,
            ].join('\r\n'),
        }
    } catch {
        return null
    }
}

export type OutsideOptions = {
    resolve: (host: string) => Promise<string[]>
    blocked?: (address: string) => boolean
    ports?: ReadonlySet<number>
    // The app's own address, wherever it is.
    site?: string
}

function dial(host: string, port: number): Promise<Socket | null> {
    return new Promise((resolve) => {
        const socket = connect({ host, port })
        const fail = (): void => {
            socket.destroy()
            resolve(null)
        }
        socket.setTimeout(CONNECT_MS, fail)
        socket.once('error', fail)
        socket.once('connect', () => {
            socket.setTimeout(0)
            socket.off('error', fail)
            resolve(socket)
        })
    })
}

function isSite(site: string, name: string, port: number): boolean {
    const { protocol, hostname, port: own } = new URL(site)
    return (
        hostname.replace(/^\[|\]$/g, '') === name
        && Number(own || (protocol === 'https:' ? 443 : 80)) === port
    )
}

// Whether an address nobody typed may be visited at all, as far as its text says.
export function plainlyPublic(href: string): boolean {
    const url = URL.parse(href)
    if (!url || !/^https?:$/.test(url.protocol)) return false
    const name = url.hostname.replace(/^\[|\]$/g, '')
    if (url.port && !PORTS.has(Number(url.port))) return false
    return isIP(name) ? !isBlocked(name) : !isPrivateHost(name)
}

// A name that cannot be looked up is not known to be private: the visit checks again.
export async function isPublic(ctx: Ctx, href: string): Promise<boolean> {
    if (!plainlyPublic(href)) return false
    const name = new URL(href).hostname
    if (!ctx.resolve || isIP(name.replace(/^\[|\]$/g, ''))) return true
    try {
        return !(await ctx.resolve(name)).some(isBlocked)
    } catch {
        return true
    }
}

const HOPS = 3

// The host's own visit of an address nobody typed: the filter of the sandbox on every hop,
// and the address checked is the one dialled, so no proxy setting or second lookup moves it.
async function visit(
    ctx: Ctx,
    href: string,
    init: RequestInit,
): Promise<Response> {
    if (!plainlyPublic(href)) throw new Error('refused address')
    const url = new URL(href)
    // Only a fake context cannot look names up.
    if (!ctx.resolve || isIP(url.hostname.replace(/^\[|\]$/g, '')))
        return ctx.fetch(href, { ...init, redirect: 'manual' })
    const found = await ctx.resolve(url.hostname)
    if (found.length === 0 || found.some(isBlocked))
        throw new Error('refused address')
    const headers = new Headers(init.headers)
    headers.set('host', url.host)
    let failed: unknown
    // A broken IPv6 route hangs until the deadline, leaving none for IPv4.
    for (const address of found.toSorted((a, b) => isIP(a) - isIP(b))) {
        const pinned = new URL(url)
        pinned.hostname = isIPv6(address) ? `[${address}]` : address
        try {
            return await ctx.fetch(pinned, {
                ...init,
                headers,
                redirect: 'manual',
                tls: { serverName: url.hostname },
            } as RequestInit)
        } catch (error) {
            failed = error
        }
    }
    throw failed
}

export function publicFetch(ctx: Ctx): Ctx['fetch'] {
    return async (input, init = {}) => {
        let href = String(input)
        for (let hop = 0; ; hop++) {
            const response = await visit(ctx, href, init)
            const location = response.headers.get('location')
            const moved = response.status >= 300 && response.status < 400
            if (init.redirect === 'manual' || !moved || !location)
                return response
            if (hop >= HOPS) throw new Error('too many redirects')
            href = new URL(location, href).href
        }
    }
}

async function reach(
    { host, port }: Target,
    options: OutsideOptions,
): Promise<Socket> {
    const blocked = options.blocked ?? isBlocked
    const name = host.replace(/^\[|\]$/g, '')
    const own = options.site !== undefined && isSite(options.site, name, port)
    if (!own && !(options.ports ?? PORTS).has(port)) throw new Error('port')
    const found = isIP(name) ? [name] : await options.resolve(name)
    if (!own && found.some(blocked)) throw new Error('address')
    // The addresses checked are the ones dialled: a second lookup could answer something else.
    for (const address of found) {
        const socket = await dial(address, port)
        if (socket) return socket
    }
    throw new Error('unreachable')
}

async function forward(
    client: Socket,
    seen: Buffer,
    end: number,
    options: OutsideOptions,
): Promise<void> {
    const refuse = (status: string): void => {
        client.end(
            `HTTP/1.1 ${status}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`,
        )
    }
    const target = targetOf(seen.subarray(0, end).toString('latin1'))
    if (!target) return refuse('400 Bad Request')
    let remote: Socket
    try {
        remote = await reach(target, options)
    } catch {
        return refuse('403 Forbidden')
    }
    const close = (): void => {
        client.destroy()
        remote.destroy()
    }
    remote.on('error', close).on('close', () => client.end())
    client.on('close', close)
    if (target.first)
        remote.write(Buffer.from(`${target.first}\r\n\r\n`, 'latin1'))
    else client.write('HTTP/1.1 200 Connection established\r\n\r\n')
    const rest = seen.subarray(end + 4)
    if (rest.length > 0) remote.write(rest)
    remote.pipe(client)
    client.pipe(remote)
}

function serve(client: Socket, options: OutsideOptions): void {
    let seen = Buffer.alloc(0)
    client.on('error', () => client.destroy())
    const onData = (chunk: Buffer): void => {
        seen = Buffer.concat([seen, chunk])
        const end = seen.indexOf('\r\n\r\n')
        if (end < 0) {
            if (seen.length > HEAD_LIMIT) client.destroy()
            return
        }
        client.off('data', onData)
        client.pause()
        void forward(client, seen, end, options)
    }
    client.on('data', onData)
}

export async function openOutside(options: OutsideOptions): Promise<Outside> {
    const dir = mkdtempSync(join(tmpdir(), 'maintain-net-'))
    writeFileSync(join(dir, 'inner.js'), inner)
    writeFileSync(join(dir, 'look.js'), look)
    writeFileSync(join(dir, 'open.js'), open)
    writeFileSync(join(dir, 'read.js'), read)
    writeFileSync(join(dir, 'trial.js'), trial)
    const server: Server = createServer((client) => serve(client, options))
    await new Promise<void>((resolve, reject) => {
        server.once('error', reject)
        server.listen(join(dir, 's'), resolve)
    })
    // An app cannot use up what the tool itself may open.
    server.maxConnections = 256
    server.unref()
    const clean = (): void => rmSync(dir, { recursive: true, force: true })
    process.once('exit', clean)
    return {
        dir,
        stop() {
            process.off('exit', clean)
            server.close()
            clean()
        },
    }
}

// Leads nowhere: for code the AI wrote, run with the owner's settings.
export const openNowhere = (): Promise<Outside> =>
    openOutside({ resolve: () => Promise.resolve([]), blocked: () => true })

const opened = new WeakMap<object, Promise<Outside>>()

export function outsideOf(ctx: Ctx): Promise<Outside> {
    const resolve = ctx.resolve
    if (!resolve) throw new Error('names cannot be looked up here')
    let outside = opened.get(resolve)
    if (!outside) {
        outside = openOutside({ resolve })
        opened.set(resolve, outside)
    }
    return outside
}

const PROXY = `http://127.0.0.1:${INSIDE_PORT}`

export const OUTSIDE_ENV: Record<string, string> = {
    ...Object.fromEntries(
        [
            'HTTP_PROXY',
            'HTTPS_PROXY',
            'http_proxy',
            'https_proxy',
            'YARN_HTTP_PROXY',
            'YARN_HTTPS_PROXY',
        ].map((name) => [name, PROXY]),
    ),
    NO_PROXY: 'localhost,127.0.0.1,::1',
    no_proxy: 'localhost,127.0.0.1,::1',
    NODE_USE_ENV_PROXY: '1',
    BUN_BE_BUN: '1',
}

export function throughOutside(
    dir: string,
    cwd: string,
    cmd: string,
    args: readonly string[],
): { binds: string[]; cmd: string; args: string[] } {
    return {
        binds: [
            '--ro-bind',
            dir,
            INSIDE_DIR,
            '--ro-bind',
            process.execPath,
            '/tmp/.maintain-run',
        ],
        cmd: '/tmp/.maintain-run',
        args: [
            `${INSIDE_DIR}/inner.js`,
            `${INSIDE_DIR}/s`,
            String(INSIDE_PORT),
            cwd,
            cmd,
            ...args,
        ],
    }
}
