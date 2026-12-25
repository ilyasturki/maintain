import * as fs from 'node:fs'
import * as later from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve, sep } from 'node:path'
import { DryRefusal } from './errors.ts'

// Every write of the program goes through here, so that a dry run is held at one place.
let only: string | null = null

export function holdWrites(dir: string): () => void {
    const before = only
    only = fs.realpathSync(dir)
    return () => {
        only = before
    }
}

type Path = fs.PathLike

const isLink = (path: string): boolean =>
    fs.lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink() ?? false

// A dangling link counts as itself here, and is refused by `allow`.
function real(path: string): string {
    try {
        return fs.realpathSync(path)
    } catch {
        const up = dirname(path)
        return up === path ? path : join(real(up), basename(path))
    }
}

const refuse = (path: string): never => {
    throw new DryRefusal(`writing ${path}`)
}

const isInside = (path: string, dir: string): boolean =>
    path === dir || path.startsWith(dir + sep)

export function allow(path: Path): void {
    if (only === null) return
    const full = resolve(String(path))
    const target = real(full)
    if (!isInside(target, only) || isLink(target)) refuse(full)
}

// What names the entry itself, never what a link points at.
function allowEntry(path: Path): void {
    if (only === null) return
    const full = resolve(String(path))
    if (!isInside(join(real(dirname(full)), basename(full)), only)) refuse(full)
}

const isThere = (path: Path): boolean => fs.existsSync(path)

const WRITING =
    fs.constants.O_WRONLY
    | fs.constants.O_RDWR
    | fs.constants.O_CREAT
    | fs.constants.O_TRUNC
    | fs.constants.O_APPEND

export function openSync(
    path: Path,
    flags: fs.OpenMode = 'r',
    mode?: fs.Mode,
): number {
    if (typeof flags === 'number' ? flags & WRITING : flags !== 'r') allow(path)
    return fs.openSync(path, flags, mode)
}

export function mkdirSync(path: Path, options?: fs.MakeDirectoryOptions): void {
    if (options?.recursive && isThere(path)) return
    allow(path)
    fs.mkdirSync(path, options)
}

export const mkdtempSync = (prefix: string): string =>
    fs.mkdtempSync(only === null ? prefix : join(only, basename(prefix)))

// An empty folder under tmp changes nothing, so a dry run may make one too.
export function mkdirInTmp(...names: string[]): string {
    const dir = join(tmpdir(), ...names)
    fs.mkdirSync(dir, { recursive: true })
    return dir
}

export function writeFileSync(
    path: Path,
    data: string | NodeJS.ArrayBufferView,
    options?: fs.WriteFileOptions,
): void {
    allow(path)
    fs.writeFileSync(path, data, options)
}

export function appendFileSync(
    path: Path,
    data: string | Uint8Array,
    options?: fs.WriteFileOptions,
): void {
    allow(path)
    fs.appendFileSync(path, data, options)
}

export function chmodSync(path: Path, mode: fs.Mode): void {
    allow(path)
    fs.chmodSync(path, mode)
}

export function renameSync(from: Path, to: Path): void {
    allowEntry(from)
    allowEntry(to)
    fs.renameSync(from, to)
}

export function rmSync(path: Path, options?: fs.RmOptions): void {
    if (options?.force && !isThere(path) && !isLink(String(path))) return
    allowEntry(path)
    fs.rmSync(path, options)
}

export function unlinkSync(path: Path): void {
    allowEntry(path)
    fs.unlinkSync(path)
}

export async function mkdir(
    path: Path,
    options?: fs.MakeDirectoryOptions,
): Promise<void> {
    if (options?.recursive && isThere(path)) return
    allow(path)
    await later.mkdir(path, options)
}

export async function writeFile(
    path: Path,
    data: string | NodeJS.ArrayBufferView,
    options?: fs.WriteFileOptions,
): Promise<void> {
    allow(path)
    await later.writeFile(path, data, options)
}

export async function rename(from: Path, to: Path): Promise<void> {
    allowEntry(from)
    allowEntry(to)
    await later.rename(from, to)
}

export async function rm(path: Path, options?: fs.RmOptions): Promise<void> {
    if (options?.force && !isThere(path) && !isLink(String(path))) return
    allowEntry(path)
    await later.rm(path, options)
}

export async function cp(
    from: string,
    to: string,
    options?: fs.CopyOptions,
): Promise<void> {
    allow(to)
    await later.cp(from, to, options)
}
