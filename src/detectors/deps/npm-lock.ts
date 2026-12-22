import { join } from 'node:path'
import type { Ctx } from '../../core/ctx.ts'
import type { App } from '../../core/registry.ts'
import { dirOf, nearestFile } from './files.ts'

export const NPM_LOCKFILES = [
    'bun.lock',
    'package-lock.json',
    'pnpm-lock.yaml',
    'bun.lockb',
    'yarn.lock',
] as const

export const DEP_SECTIONS = [
    'dependencies',
    'devDependencies',
    'optionalDependencies',
] as const

export type PackageManager = 'bun' | 'npm' | 'pnpm' | 'yarn'

export type NpmLock = {
    file: string
    pm: PackageManager
    parsed: boolean
    specs: Record<string, string> | null
    resolved: Map<string, string>
}

type Table = Record<string, unknown>

const isTable = (value: unknown): value is Table =>
    typeof value === 'object' && value !== null && !Array.isArray(value)

function sectionSpecs(workspace: unknown): Record<string, string> {
    const specs: Record<string, string> = {}
    if (!isTable(workspace)) return specs
    for (const section of DEP_SECTIONS) {
        const entries = workspace[section]
        if (!isTable(entries)) continue
        for (const [name, spec] of Object.entries(entries))
            if (typeof spec === 'string') specs[name] = spec
    }
    return specs
}

function relativeDir(lockDir: string, manifestDir: string): string {
    return lockDir === '' ? manifestDir : manifestDir.slice(lockDir.length + 1)
}

function parseBun(text: string, rel: string): Omit<NpmLock, 'file' | 'pm'> {
    const lock = Bun.JSONC.parse(text) as Table
    const workspaces = isTable(lock.workspaces) ? lock.workspaces : {}
    const resolved = new Map<string, string>()
    const packages = isTable(lock.packages) ? lock.packages : {}
    for (const [key, value] of Object.entries(packages)) {
        const ident = Array.isArray(value) ? value[0] : null
        if (typeof ident !== 'string' || !ident.startsWith(`${key}@`)) continue
        const version = ident.slice(key.length + 1)
        if (/^\d/.test(version)) resolved.set(key, version)
    }
    const workspace = workspaces[rel]
    return {
        parsed: true,
        specs: workspace === undefined ? null : sectionSpecs(workspace),
        resolved,
    }
}

function parseNpm(text: string, rel: string): Omit<NpmLock, 'file' | 'pm'> {
    const lock = JSON.parse(text) as Table
    const packages = isTable(lock.packages) ? lock.packages : {}
    const resolved = new Map<string, string>()
    for (const [key, value] of Object.entries(packages)) {
        if (!key.startsWith('node_modules/') || !isTable(value)) continue
        const name = key.slice('node_modules/'.length)
        if (name.includes('node_modules/')) continue
        if (typeof value.version === 'string') resolved.set(name, value.version)
    }
    const workspace = packages[rel]
    return {
        parsed: true,
        specs: workspace === undefined ? null : sectionSpecs(workspace),
        resolved,
    }
}

function parsePnpm(text: string, rel: string): Omit<NpmLock, 'file' | 'pm'> {
    const lock = Bun.YAML.parse(text) as Table
    const importers = isTable(lock.importers) ? lock.importers : null
    const importer = importers ? importers[rel === '' ? '.' : rel] : lock
    const specs: Record<string, string> = {}
    const resolved = new Map<string, string>()
    if (isTable(importer)) {
        const legacy = isTable(importer.specifiers) ? importer.specifiers : {}
        for (const section of DEP_SECTIONS) {
            const entries = importer[section]
            if (!isTable(entries)) continue
            for (const [name, entry] of Object.entries(entries)) {
                const version = isTable(entry) ? entry.version : entry
                const specifier =
                    isTable(entry) ? entry.specifier : legacy[name]
                if (typeof specifier === 'string') specs[name] = specifier
                if (typeof version === 'string')
                    resolved.set(name, version.replace(/\(.*$/, ''))
            }
        }
    }
    return {
        parsed: true,
        specs: isTable(importer) ? specs : null,
        resolved,
    }
}

export async function readNpmLock(
    ctx: Ctx,
    app: App,
    files: Set<string>,
    manifest: string,
    prefer?: PackageManager | null,
): Promise<NpmLock | null> {
    const manifestDir = dirOf(manifest)
    const preferred = NPM_LOCKFILES.filter((name) =>
        name.startsWith(prefer === 'npm' ? 'package-lock' : `${prefer ?? '?'}`),
    )
    const file =
        nearestFile(files, manifestDir, preferred)
        ?? nearestFile(files, manifestDir, NPM_LOCKFILES)
    if (!file) return null
    const name = file.split('/').pop()!
    const pm: PackageManager =
        name === 'bun.lock' || name === 'bun.lockb' ? 'bun'
        : name === 'package-lock.json' ? 'npm'
        : name === 'pnpm-lock.yaml' ? 'pnpm'
        : 'yarn'
    const empty = { file, pm, parsed: false, specs: null, resolved: new Map() }
    if (name === 'bun.lockb' || name === 'yarn.lock') return empty
    const text = await ctx.readFile(join(app.path, file))
    if (text === null) return empty
    const rel = relativeDir(dirOf(file), manifestDir)
    try {
        const parsed =
            pm === 'bun' ? parseBun(text, rel)
            : pm === 'npm' ? parseNpm(text, rel)
            : parsePnpm(text, rel)
        return { file, pm, ...parsed }
    } catch (error) {
        throw new Error(
            `${file} could not be parsed: ${(error as Error).message}`,
            { cause: error },
        )
    }
}

export function manifestSpecs(manifest: unknown): Record<string, string> {
    return sectionSpecs(manifest)
}
