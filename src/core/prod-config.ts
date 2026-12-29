import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { isPublic } from '../fix/outside.ts'
import type { Ctx } from './ctx.ts'
import type { App } from './registry.ts'
import { type Table, fail, isTable, parseToml, rejectUnknown } from './toml.ts'

export const COMPARES = ['package', 'sha'] as const
export type Compare = (typeof COMPARES)[number]

export type ProdVersion = { path: string; key: string; compare: Compare }

export type ProdApp = {
    urls: string[]
    paths: string[]
    expect: string | null
    version: ProdVersion | null
    versionLagHours: number | null
}

export const DEFAULT_VERSION_LAG_HOURS = 24
export const DEFAULT_NETWORK_PROBE = 'https://www.cloudflare.com/cdn-cgi/trace'
export const DEFAULT_DEPLOY_WAIT_MINUTES = 30

export type ProdGlobal = {
    versionLagHours: number | null
    networkProbe: string | null
    deployWaitMinutes: number | null
    apps: Record<string, Partial<ProdApp>>
}

export type ProdConfig = {
    urls: string[]
    paths: string[]
    expect: string | null
    version: ProdVersion | null
    versionLagHours: number
    networkProbe: string
    deployWaitMinutes: number
    hash: string
    fromPage?: boolean
}

const APP_KEYS = ['urls', 'paths', 'expect', 'version', 'versionLagHours']

const LOCAL = /^(?:localhost|127\.0\.0\.1|\[::1\])$/

export function isLocalHost(host: string): boolean {
    return LOCAL.test(host)
}

function origin(file: string, key: string, value: unknown): string {
    const bad = (): never =>
        fail(file, key, 'an https origin such as "https://example.org"')
    if (typeof value !== 'string') return bad()
    let parsed: URL
    try {
        parsed = new URL(value)
    } catch {
        return bad()
    }
    const secure = parsed.protocol === 'https:'
    const local = parsed.protocol === 'http:' && isLocalHost(parsed.hostname)
    if (!secure && !local) return bad()
    if (
        parsed.pathname !== '/'
        || parsed.search
        || parsed.hash
        || parsed.username
    )
        return bad()
    return parsed.origin
}

function probeUrl(file: string, key: string, value: unknown): string {
    try {
        const parsed = new URL(String(value))
        if (
            parsed.protocol === 'https:'
            || (parsed.protocol === 'http:' && isLocalHost(parsed.hostname))
        )
            return parsed.href
    } catch {
        // reported below
    }
    return fail(file, key, 'an https url such as "https://example.org/"')
}

function route(file: string, key: string, value: unknown): string {
    if (
        typeof value !== 'string'
        || !value.startsWith('/')
        || value.startsWith('//')
        || /\s/.test(value)
    )
        return fail(file, key, 'a path starting with /')
    return value
}

function parseVersion(file: string, prefix: string, value: unknown) {
    if (!isTable(value)) return fail(file, `${prefix}version`, 'a table')
    rejectUnknown(file, value, `${prefix}version.`, ['path', 'key', 'compare'])
    const compare = value.compare ?? 'package'
    if (!COMPARES.includes(compare as Compare))
        fail(file, `${prefix}version.compare`, `one of ${COMPARES.join(', ')}`)
    const key = value.key ?? 'version'
    if (typeof key !== 'string' || key === '')
        fail(file, `${prefix}version.key`, 'a non-empty key')
    return {
        path: route(file, `${prefix}version.path`, value.path),
        key: key as string,
        compare: compare as Compare,
    }
}

export function parseProdApp(
    file: string,
    value: unknown,
    prefix: string,
): Partial<ProdApp> {
    if (!isTable(value)) return fail(file, prefix.slice(0, -1), 'a table')
    rejectUnknown(file, value, prefix, APP_KEYS)
    const out: Partial<ProdApp> = {}
    if (value.urls !== undefined) {
        if (!Array.isArray(value.urls) || value.urls.length === 0)
            fail(file, `${prefix}urls`, 'a non-empty list of https origins')
        out.urls = [
            ...new Set(
                (value.urls as unknown[]).map((u) =>
                    origin(file, `${prefix}urls`, u),
                ),
            ),
        ]
    }
    if (value.paths !== undefined) {
        if (!Array.isArray(value.paths) || value.paths.length === 0)
            fail(file, `${prefix}paths`, 'a non-empty list of paths')
        out.paths = [
            ...new Set(
                (value.paths as unknown[]).map((p) =>
                    route(file, `${prefix}paths`, p),
                ),
            ),
        ]
    }
    if (value.expect !== undefined) {
        if (typeof value.expect !== 'string' || value.expect === '')
            fail(file, `${prefix}expect`, 'a non-empty text')
        out.expect = value.expect as string
    }
    if (value.version !== undefined)
        out.version = parseVersion(file, prefix, value.version)
    if (value.versionLagHours !== undefined) {
        const hours = value.versionLagHours
        if (typeof hours !== 'number' || !(hours >= 0))
            fail(file, `${prefix}versionLagHours`, 'a number of hours')
        out.versionLagHours = hours as number
    }
    return out
}

export function parseProdGlobal(file: string, value: unknown): ProdGlobal {
    if (!isTable(value)) return fail(file, 'prod', 'a table')
    const out: ProdGlobal = {
        versionLagHours: null,
        networkProbe: null,
        deployWaitMinutes: null,
        apps: {},
    }
    for (const [key, entry] of Object.entries(value)) {
        if (key === 'networkProbe')
            out.networkProbe = probeUrl(file, 'prod.networkProbe', entry)
        else if (key === 'deployWaitMinutes') {
            if (typeof entry !== 'number' || !(entry > 0))
                fail(file, 'prod.deployWaitMinutes', 'a number of minutes')
            out.deployWaitMinutes = entry as number
        } else if (key === 'versionLagHours') {
            if (typeof entry !== 'number' || !(entry >= 0))
                fail(file, 'prod.versionLagHours', 'a number of hours')
            out.versionLagHours = entry as number
        } else out.apps[key] = parseProdApp(file, entry, `prod.${key}.`)
    }
    return out
}

export function validateProd(
    file: string,
    table: Table,
    scope: 'global' | 'repo',
): void {
    if (table.prod === undefined) return
    if (scope === 'global') parseProdGlobal(file, table.prod)
    else parseProdApp(file, table.prod, 'prod.')
}

export function resolveProd(
    appId: string,
    global: ProdGlobal | null,
): ProdConfig | null {
    const merged: Partial<ProdApp> = { ...global?.apps[appId] }
    if (!merged.urls || merged.urls.length === 0) return null
    const config = {
        urls: merged.urls,
        paths: merged.paths ?? ['/'],
        expect: merged.expect ?? null,
        version: merged.version ?? null,
        versionLagHours:
            merged.versionLagHours
            ?? global?.versionLagHours
            ?? DEFAULT_VERSION_LAG_HOURS,
    }
    return {
        ...config,
        networkProbe: global?.networkProbe ?? DEFAULT_NETWORK_PROBE,
        deployWaitMinutes:
            global?.deployWaitMinutes ?? DEFAULT_DEPLOY_WAIT_MINUTES,
        hash: createHash('sha256')
            .update(JSON.stringify(config))
            .digest('hex')
            .slice(0, 12),
    }
}

export async function loadProdGlobal(
    ctx: Ctx,
    configDir: string,
): Promise<{ file: string; text: string | null; prod: ProdGlobal | null }> {
    const file = join(configDir, 'config.toml')
    const text = await ctx.readFile(file)
    if (text === null) return { file, text, prod: null }
    const table = parseToml(file, text)
    return {
        file,
        text,
        prod:
            table.prod === undefined ? null : parseProdGlobal(file, table.prod),
    }
}

// A homepage on one of these is where the code is kept, not the app.
const CODE_HOSTS =
    /^(www\.)?(github|gitlab|bitbucket|codeberg|npmjs)\.(com|org)$/

// The address the page knows, watched when no table says otherwise.
async function pageAddress(
    ctx: Ctx,
    app: App,
    global: ProdGlobal | null,
): Promise<URL | null> {
    if (!app.url || global?.apps[app.id]) return null
    const url = new URL(app.url)
    // Probes are https only: a plain address would read as down.
    if (url.protocol !== 'https:' || CODE_HOSTS.test(url.hostname)) return null
    return (await isPublic(ctx, app.url)) ? url : null
}

export async function loadProdConfig(
    ctx: Ctx,
    app: App,
    configDir: string | undefined,
): Promise<ProdConfig | null> {
    let global: ProdGlobal | null = null
    if (configDir) global = (await loadProdGlobal(ctx, configDir)).prod
    const address = await pageAddress(ctx, app, global)
    if (!address) return resolveProd(app.id, global)
    const config = resolveProd(app.id, {
        versionLagHours: global?.versionLagHours ?? null,
        networkProbe: global?.networkProbe ?? null,
        deployWaitMinutes: global?.deployWaitMinutes ?? null,
        apps: {
            [app.id]: {
                urls: [address.origin],
                paths: [`${address.pathname}${address.search}`],
            },
        },
    })
    return config && { ...config, fromPage: true }
}

export async function watchedFromPage(
    ctx: Ctx,
    app: App,
    configDir: string,
): Promise<boolean> {
    const { prod } = await loadProdGlobal(ctx, configDir)
    return (await pageAddress(ctx, app, prod)) !== null
}

function tomlString(value: string): string {
    return JSON.stringify(value)
}

export function prodBlock(appId: string, config: Partial<ProdApp>): string {
    const lines = [`[prod.${tomlKey(appId)}]`]
    if (config.urls)
        lines.push(`urls = [${config.urls.map(tomlString).join(', ')}]`)
    if (config.paths)
        lines.push(`paths = [${config.paths.map(tomlString).join(', ')}]`)
    if (config.expect) lines.push(`expect = ${tomlString(config.expect)}`)
    if (config.version)
        lines.push(
            `version = { path = ${tomlString(config.version.path)}, key = ${tomlString(config.version.key)}, compare = ${tomlString(config.version.compare)} }`,
        )
    if (config.versionLagHours !== undefined && config.versionLagHours !== null)
        lines.push(`versionLagHours = ${config.versionLagHours}`)
    return `${lines.join('\n')}\n`
}

function tomlKey(key: string): string {
    return /^[A-Za-z0-9_-]+$/.test(key) ? key : tomlString(key)
}

const HEADER = /^\s*\[\[?\s*[A-Za-z0-9_."'-]+\s*\]\]?\s*(?:#.*)?$/

function headerKey(line: string): string | null {
    const match =
        /^\s*\[\s*prod\s*\.\s*(?:"([^"]+)"|([A-Za-z0-9_-]+))\s*[\].]/.exec(line)
    return match ? (match[1] ?? match[2] ?? null) : null
}

export function withoutProdBlock(text: string, appId: string): string {
    const lines = text.split('\n')
    const out: string[] = []
    let skipping = false
    for (const line of lines) {
        if (HEADER.test(line)) skipping = headerKey(line) === appId
        if (!skipping) out.push(line)
    }
    return out.join('\n')
}

export function withProdBlock(
    text: string | null,
    appId: string,
    config: Partial<ProdApp>,
): string {
    const base = withoutProdBlock(text ?? '', appId).replace(/\n*$/, '')
    return `${base ? `${base}\n\n` : ''}${prodBlock(appId, config)}`
}
