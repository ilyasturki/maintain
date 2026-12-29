import { Database, constants } from 'bun:sqlite'
import { copyFileSync, existsSync, realpathSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { Ctx, ExecOptions } from './ctx.ts'
import { holdWrites, mkdtempSync, rmSync } from './disk.ts'
import { DryRefusal } from './errors.ts'
import { safeGitEnv } from './git.ts'

type Allowed = (args: readonly string[]) => boolean

const always: Allowed = () => true

// The git commands that only read what is on this computer, and in which form.
const READS: Record<string, Allowed> = {
    '--version': always,
    'cat-file': always,
    'check-ignore': always,
    config: ([first]) =>
        /^(--get|--get-all|--get-regexp|--list)$/.test(first ?? ''),
    diff: always,
    'for-each-ref': always,
    grep: (args) => !args.some((arg) => /^(-[^-]*O|--op)/.test(arg)),
    log: always,
    'ls-files': always,
    'ls-tree': always,
    'merge-base': always,
    remote: ([first]) => first === 'get-url',
    'rev-list': always,
    'rev-parse': always,
    show: always,
    'show-ref': always,
    status: always,
    'symbolic-ref': (args) =>
        args.filter((arg) => !arg.startsWith('-')).length === 1
        && !args.some((arg) => /^(-d|--delete|-m)$/.test(arg)),
}

const SIGNED = ['--no-ext-diff', '--no-textconv', '--no-show-signature']
const RUNS_PROGRAMS: Record<string, string[]> = {
    diff: ['--no-ext-diff', '--no-textconv'],
    log: SIGNED,
    show: SIGNED,
}

// Without the settings of the owner, nor a sign-in, which another program would have to give.
const GIT_ENV = {
    ...safeGitEnv({ source: {} }),
    GIT_OPTIONAL_LOCKS: '0',
    GIT_NO_LAZY_FETCH: '1',
}

function readingGit(args: readonly string[]): string[] | null {
    let at = 0
    while (args[at] === '--no-optional-locks' || args[at] === '-C')
        at += args[at] === '-C' ? 2 : 1
    const [verb = '', ...rest] = args.slice(at)
    if (!Object.hasOwn(READS, verb) || !READS[verb]?.(rest)) return null
    if (rest.some((arg) => arg.startsWith('--outp'))) return null
    return [...args.slice(0, at), verb, ...(RUNS_PROGRAMS[verb] ?? []), ...rest]
}

const opensPage: Allowed = ([address = '', ...more]) =>
    more.length === 0 && address.startsWith('http://')

function allowed(
    cmd: string,
    args: readonly string[],
    opts: ExecOptions | undefined,
): Parameters<Ctx['exec']> | null {
    if (cmd === 'xdg-open' || cmd === 'open')
        return opensPage(args) ? [cmd, args, opts] : null
    if (cmd !== 'git') return null
    const reading = readingGit(args)
    return (
        reading && [
            cmd,
            reading,
            { ...opts, env: { ...opts?.env, ...GIT_ENV } },
        ]
    )
}

const sending = async (host: string): Promise<never> => {
    throw new DryRefusal(`reaching ${host}`)
}

// All that a dry run may do outside: what is not named here is refused, whoever asks.
export function dryCtx(ctx: Ctx): Ctx {
    return {
        dry: true,
        ...(ctx.configDir ? { configDir: ctx.configDir } : {}),
        ...(ctx.signIn ? { signIn: ctx.signIn } : {}),
        now: ctx.now,
        load: ctx.load,
        readFile: ctx.readFile,
        glob: ctx.glob,
        log: ctx.log,
        cache: { read: ctx.cache.read, write: async () => {} },
        tls: { peer: sending },
        resolve: sending,
        dial: ({ host }) => sending(host),
        secure: (_socket, host) => sending(host),
        fetch: (input) => sending(new URL(String(input)).host),
        async exec(cmd, args, opts) {
            const call = allowed(cmd, args, opts)
            if (!call)
                throw new DryRefusal(
                    `running ${[cmd, ...args].join(' ').slice(0, 120)}`,
                )
            return ctx.exec(...call)
        },
    }
}

// For a command that only reads: it may ask, and keeps nothing of the answer.
export const lookCtx = (ctx: Ctx): Ctx => ({
    ...ctx,
    cache: { read: ctx.cache.read, write: async () => {} },
})

const READ_ATTEMPTS = 20

const stamp = (file: string): string => {
    const found = statSync(file, { throwIfNoEntry: false })
    return found ? `${found.ino} ${found.size} ${found.mtimeMs}` : ''
}

// Nobody has it open: the bytes are the whole of it, once they did not move while copied.
function copyFiles(from: string, to: string): boolean {
    const parts = ['', '-wal']
    const seen = (): string => parts.map((part) => stamp(from + part)).join()
    const before = seen()
    for (const part of parts) {
        rmSync(to + part, { force: true })
        if (existsSync(from + part)) copyFileSync(from + part, to + part)
    }
    return before === seen()
}

// `readonly_shm` keeps SQLite from writing beside a database it only reads.
function copyLive(from: string, to: string): boolean {
    // `VACUUM INTO` refuses a file that is there, as an earlier try may have left.
    for (const part of ['', '-wal']) rmSync(to + part, { force: true })
    try {
        const db = new Database(
            `${pathToFileURL(from).href}?readonly_shm=1`,
            constants.SQLITE_OPEN_READONLY | constants.SQLITE_OPEN_URI,
        )
        try {
            db.exec('PRAGMA busy_timeout = 5000')
            db.query('VACUUM INTO ?').run(to)
            return true
        } finally {
            db.close()
        }
    } catch {
        rmSync(to, { force: true })
        return false
    }
}

function copyDb(from: string, to: string): void {
    for (let left = READ_ATTEMPTS; left > 0; left--) {
        if (existsSync(`${from}-shm`) && copyLive(from, to)) return
        if (!existsSync(from) || copyFiles(from, to)) return
        Bun.sleepSync(50)
    }
    throw new Error(`${from} could not be copied while it is being written`)
}

export type Throwaway = {
    dir: string
    file: string
    remove(options?: { keepHolding?: boolean }): void
}

// A copy of the database to work on, the only place that may be written until it is removed.
export function throwaway(home: string): Throwaway {
    const dir = mkdtempSync(join(tmpdir(), 'maintain-dry-'))
    const clear = (): void => rmSync(dir, { recursive: true, force: true })
    process.on('exit', clear)
    let release: (() => void) | null = null
    const remove: Throwaway['remove'] = ({ keepHolding } = {}) => {
        process.off('exit', clear)
        clear()
        if (!keepHolding) release?.()
    }
    try {
        const file = join(dir, 'maintain.db')
        const from = join(home, 'maintain.db')
        // SQLite keeps its latest writes beside the file itself, not beside a link to it.
        copyDb(existsSync(from) ? realpathSync(from) : from, file)
        release = holdWrites(dir)
        return { dir, file, remove }
    } catch (error) {
        remove()
        throw error
    }
}
