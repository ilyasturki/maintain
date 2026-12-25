import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { chmodSync, mkdirSync, rmSync, writeFileSync } from '../core/disk.ts'
import type { ExecResult } from '../core/ctx.ts'
import { safeGit } from '../core/git.ts'
import { INSTALLED } from '../core/outputs.ts'
import { FixError, type FixEnv } from './env.ts'
import { git, gitOut, stillOf, vaultOf } from './git.ts'
import { cloneCtx, sandboxActive, sandboxRefusal } from './sandbox.ts'

const TIMEOUT_MS = 10 * 60_000
const SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/

const OPEN = `set -e
G=$(mktemp -d)
trap 'find "$G" -delete' EXIT
mkdir -p "$G/objects/info" "$G/refs" "$G/info"
printf '%s\\n' "$VAULT/objects" > "$G/objects/info/alternates"
cp "$VAULT/config" "$G/config"
cp "$VAULT/info/exclude" "$G/info/exclude"
if [ -f "$VAULT/info/made" ]; then cat "$VAULT/info/made" >> "$G/info/exclude"; fi
echo 'ref: refs/heads/none' > "$G/HEAD"
export GIT_DIR="$G" GIT_WORK_TREE="$PWD"
git config core.symlinks true
`

// The files after the base are the AI's own: what an install wrote beside them never hides them.
const TAKE = `${OPEN}
B=$1
shift
git read-tree "$B"
git update-index -q --refresh > /dev/null || true
git add -A > /dev/null
cp "$VAULT/info/exclude" "$G/info/exclude"
for F do
    if { [ -f "$F" ] || [ -L "$F" ]; } && ! git check-ignore -q --no-index -- "$F"; then
        git add -f -- ":(literal)$F" > /dev/null 2>&1 || true
    fi
done
T=$(git write-tree)
echo "$T"
printf '%s\\n^%s\\n' "$T" "$B" | git pack-objects -q --revs --stdout | base64 | head -c 600000000
`

const UNTRACKED = `${OPEN}
git read-tree "$1"
git ls-files --others --directory --no-empty-directory -z
`

const LEFT_OUT = `${OPEN}
git read-tree "$1"
git ls-files --others --ignored --exclude-standard --directory --no-empty-directory -z
`

const STAMPS = `for F do
    stat -c '%i %z' -- "$F" 2> /dev/null || echo gone
done
`

const LAY = `${OPEN}
if [ "$2" = all ]; then
    chmod -R u+rwX . 2> /dev/null || true
    find . -mindepth 1 -delete
    case "$KEEP" in
        '') mkdir .git ;;
        *) printf 'gitdir: %s\\n' "$KEEP" > .git ;;
    esac
fi
git read-tree "$1"
git update-index -q --refresh > /dev/null || true
git checkout-index -q -f -a
git clean -ffdq
`

const PUT_BACK = `${OPEN}
R=$1
shift
git read-tree "$R"
for F do
    find "./$F" -delete 2> /dev/null || true
    if [ -n "$(git ls-files -- ":(literal)$F")" ]; then git checkout-index -q -f -- "$F"; fi
done
`

async function inside(
    env: FixEnv,
    dir: string,
    script: string,
    args: string[],
    writes: boolean,
    at = dir,
): Promise<ExecResult> {
    const sandbox = await sandboxActive(env)
    const vault = vaultOf(dir)
    mkdirSync(at, { recursive: true })
    chmodSync(at, 0o755)
    // Work cut short is still taken out: only the app's own commands stop with the signal.
    const { signal: _, ...steady } = env
    return await cloneCtx(steady, {
        network: false,
        sandbox,
        scratch: `${vault}.scratch`,
        handling: writes ? 'write' : 'read',
        copyOf: dir,
    }).exec('sh', ['-c', script, 'sh', ...args], {
        cwd: at,
        env: {
            VAULT: vault,
            KEEP: sandbox ? '' : vault,
            GIT_CONFIG_GLOBAL: '/dev/null',
            GIT_CONFIG_NOSYSTEM: '1',
        },
        timeoutMs: TIMEOUT_MS,
        group: true,
    })
}

const treeOf = (env: FixEnv, dir: string, ref: string): Promise<string> =>
    gitOut(env, dir, ['rev-parse', '--verify', `${ref}^{tree}`])

const failed = (what: string, run: ExecResult): FixError =>
    new FixError(
        `${what}: ${run.timedOut ? 'it took too long' : (run.stderr || run.stdout).trim().slice(0, 400)}`,
    )

type Entry = { mode: string; sha: string; path: string }

async function changedEntries(
    env: FixEnv,
    dir: string,
    base: string,
    tree: string,
): Promise<Entry[]> {
    const raw = await gitOut(env, dir, [
        'diff-tree',
        '-r',
        '-z',
        '--raw',
        '--no-renames',
        '--no-abbrev',
        `${base}^{tree}`,
        tree,
    ])
    const parts = raw.split('\0')
    const found: Entry[] = []
    for (let i = 0; i + 1 < parts.length; i += 2) {
        const [, mode, , sha] = (parts[i] as string).split(' ')
        found.push({
            mode: mode as string,
            sha: sha as string,
            path: parts[i + 1] as string,
        })
    }
    return found
}

// What a filesystem that folds case, trailing dots or invisible characters would take for `.git`.
const isGitName = (part: string): boolean =>
    /^(?:\.git|git~\d+)(?:[ .]*|:.*)$/i.test(
        part
            .normalize('NFKC')
            .replace(/\p{Default_Ignorable_Code_Point}/gu, ''),
    )

export function linkProblem(path: string, target: string): string | null {
    if (target === '' || target.startsWith('/') || /[\0\\]/.test(target))
        return 'leads outside the app'
    const at = path.split('/').slice(0, -1)
    let named = false
    for (const part of target.split('/')) {
        if (part === '' || part === '.') continue
        if (isGitName(part)) return 'leads into the history of the app'
        if (part !== '..') {
            named = true
            at.push(part)
        } else if (named)
            // Behind a name that is itself a link, `..` goes up from somewhere else.
            return 'takes a way that cannot be followed safely'
        else if (at.pop() === undefined) return 'leads outside the app'
    }
    return null
}

function refuse(path: string, why: string): never {
    throw new FixError(
        `the change cannot be taken: ${JSON.stringify(path)} ${why}`,
    )
}

export async function checkTree(
    env: FixEnv,
    dir: string,
    base: string,
    tree: string,
): Promise<void> {
    for (const { mode, sha, path } of await changedEntries(
        env,
        dir,
        base,
        tree,
    )) {
        if (mode === '000000') continue
        if (
            path.split('/').some(isGitName)
            || /(?:^|\/)\.gitmodules$/i.test(path)
        )
            refuse(path, 'is a part of git itself')
        if (mode === '100644' || mode === '100755') continue
        if (mode === '160000') refuse(path, 'is another repository')
        if (mode !== '120000') refuse(path, 'is not an ordinary file')
        const target = await git(env, dir, ['cat-file', 'blob', sha])
        const why =
            target.code === 0 ?
                linkProblem(path, target.stdout)
            :   'cannot be read'
        if (why) refuse(path, why)
    }
}

const emptyPack = (pack: Buffer): boolean =>
    pack.length >= 12 && pack.readUInt32BE(8) === 0

// The folder as it is now, as checked objects of the vault. Nothing in it is opened from out here.
export async function takeTree(
    env: FixEnv,
    dir: string,
    base: string,
): Promise<string> {
    const refusal = await sandboxRefusal(env)
    if (refusal) throw new FixError(refusal)
    const from = await treeOf(env, dir, base)
    const run = await inside(env, dir, TAKE, [from, ...authored(dir)], false)
    if (run.code !== 0) throw failed('the change cannot be taken', run)
    const cut = run.stdout.indexOf('\n')
    const tree = run.stdout.slice(0, cut)
    if (!SHA.test(tree))
        throw new FixError('the change cannot be taken: no tree came out')
    const pack = Buffer.from(run.stdout.slice(cut + 1), 'base64')
    if (!emptyPack(pack))
        await gitOut(env, dir, ['index-pack', '--strict', '--stdin'], {
            input: pack,
            timeoutMs: TIMEOUT_MS,
        })
    if ((await gitOut(env, dir, ['cat-file', '-t', tree])) !== 'tree')
        throw new FixError('the change cannot be taken: no tree came out')
    await gitOut(env, dir, ['rev-list', '--objects', '--quiet', tree])
    await checkTree(env, dir, base, tree)
    return tree
}

// A copy the app never writes, for whatever reads the app from out here. Links are plain files in it.
export async function layStill(
    env: FixEnv,
    dir: string,
    ref: string,
): Promise<string> {
    const still = stillOf(dir)
    const vault = vaultOf(dir)
    const lay = () =>
        safeGit(
            env.ctx,
            still,
            ['-c', 'core.symlinks=false', 'read-tree', '--reset', '-u', ref],
            { timeoutMs: TIMEOUT_MS },
        )
    const fresh = (): void => {
        rmSync(still, { recursive: true, force: true })
        rmSync(join(vault, 'index'), { force: true })
        rmSync(join(vault, 'index.lock'), { force: true })
        mkdirSync(still, { recursive: true })
        writeFileSync(join(still, '.git'), `gitdir: ${vault}\n`)
    }
    if (!existsSync(join(still, '.git'))) fresh()
    let laid = await lay()
    if (laid.code !== 0) {
        fresh()
        laid = await lay()
    }
    if (laid.code !== 0) throw failed('the app cannot be laid out', laid)
    return still
}

const madeFile = (dir: string): string => join(vaultOf(dir), 'info', 'made')
const authoredFile = (dir: string): string =>
    join(vaultOf(dir), 'info', 'authored')

const read = (file: string): string =>
    existsSync(file) ? readFileSync(file, 'utf8') : ''

const authored = (dir: string): string[] =>
    read(authoredFile(dir)).split('\0').filter(Boolean)

export function addAuthored(dir: string, paths: readonly string[]): void {
    const own = paths
        .map((path) => relative(dir, resolve(dir, path)))
        .filter((path) => path !== '' && !path.startsWith('..'))
    if (own.length === 0) return
    const all = new Set([...authored(dir), ...own])
    writeFileSync(authoredFile(dir), [...all].join('\0'))
}

export const isAuthored = (dir: string, path: string): boolean =>
    authored(dir).includes(path)

// What an install or a build wrote is never part of a change.
export function addMade(dir: string, paths: readonly string[]): void {
    const lines = paths
        .filter((path) => !path.includes('\n'))
        .map(
            (path) =>
                `/${path.replace(/[\\*?[\]]/g, '\\$&').replace(/ $/, '\\ ')}`,
        )
    const all = new Set([...read(madeFile(dir)).split('\n'), ...lines])
    all.delete('')
    writeFileSync(madeFile(dir), [...all, ''].join('\n'))
}

export function forgetOutputs(dir: string): void {
    rmSync(madeFile(dir), { force: true })
    rmSync(authoredFile(dir), { force: true })
}

async function listed(
    env: FixEnv,
    dir: string,
    script: string,
    ref: string,
    at = dir,
): Promise<string[]> {
    const tree = await treeOf(env, dir, ref)
    const run = await inside(env, dir, script, [tree], false, at)
    if (run.code !== 0) throw failed('the app cannot be read', run)
    return run.stdout.split('\0').filter(Boolean)
}

export const observeMade = async (
    env: FixEnv,
    dir: string,
    ref: string,
): Promise<void> => addMade(dir, await listed(env, dir, UNTRACKED, ref))

export const leftOut = (
    env: FixEnv,
    dir: string,
    ref: string,
): Promise<string[]> => listed(env, dir, LEFT_OUT, ref)

// One line per file, changed by any write to it.
export async function stamps(
    env: FixEnv,
    dir: string,
    at: string,
    files: string[],
): Promise<string[]> {
    if (files.length === 0) return []
    const run = await inside(env, dir, STAMPS, files, false, at)
    if (run.code !== 0) throw failed('the app cannot be read', run)
    return run.stdout.trimEnd().split('\n')
}

export async function layTree(
    env: FixEnv,
    dir: string,
    ref: string,
    how: 'all' | 'keep-ignored',
    at = dir,
): Promise<void> {
    await layStill(env, dir, ref)
    const tree = await treeOf(env, dir, ref)
    writeFileSync(
        join(vaultOf(dir), 'info', 'exclude'),
        `${INSTALLED.join('\n')}\n`,
    )
    const run = await inside(env, dir, LAY, [tree, how], true, at)
    if (run.code !== 0) throw failed('the app cannot be laid out', run)
}

export async function putBack(
    env: FixEnv,
    dir: string,
    ref: string,
    files: string[],
): Promise<void> {
    if (files.length === 0) return
    const tree = await treeOf(env, dir, ref)
    const run = await inside(env, dir, PUT_BACK, [tree, ...files], true)
    if (run.code !== 0) throw failed('a file cannot be put back', run)
}

export const WRITE_FILE = 'mkdir -p -- "$(dirname -- "$1")" && cat > "$1"'

export async function putFile(
    env: FixEnv,
    dir: string,
    file: string,
    content: string,
): Promise<void> {
    const run = await cloneCtx(env, {
        network: false,
        sandbox: await sandboxActive(env),
    }).exec('sh', ['-c', WRITE_FILE, 'sh', file], { cwd: dir, input: content })
    if (run.code !== 0) throw failed(`${file} cannot be written`, run)
}

export async function fileAt(
    env: FixEnv,
    dir: string,
    ref: string,
    file: string,
): Promise<string | null> {
    const shown = await git(env, dir, ['show', `${ref}:${file}`])
    return shown.code === 0 ? shown.stdout : null
}

export async function commitTree(
    env: FixEnv,
    dir: string,
    options: {
        tree: string
        parents: string[]
        message: string
        extra?: Record<string, string>
    },
): Promise<string> {
    return await gitOut(
        env,
        dir,
        [
            'commit-tree',
            options.tree,
            ...options.parents.flatMap((parent) => ['-p', parent]),
            '-F',
            '-',
        ],
        {
            input: options.message,
            ...(options.extra ? { extra: options.extra } : {}),
        },
    )
}

export type Merged = { tree: string } | { clash: string }

// Puts on `onto` what changed between `from` and `to`, whatever their history.
export async function carry(
    env: FixEnv,
    dir: string,
    change: { from: string; to: string; onto: string },
): Promise<Merged> {
    const merged = await git(env, dir, [
        'merge-tree',
        '--write-tree',
        `--merge-base=${change.from}`,
        change.onto,
        change.to,
    ])
    const tree = merged.stdout.split('\n')[0] as string
    return merged.code === 0 && SHA.test(tree) ?
            { tree }
        :   { clash: (merged.stderr || merged.stdout).trim().slice(0, 300) }
}

export async function withIndex<T>(
    env: FixEnv,
    dir: string,
    run: (
        git: (args: string[], input?: string) => Promise<string>,
    ) => Promise<T>,
): Promise<T> {
    const index = join(vaultOf(dir), `index.${randomUUID()}`)
    try {
        return await run((args, input) =>
            gitOut(env, dir, args, {
                extra: { GIT_INDEX_FILE: index },
                ...(input === undefined ? {} : { input }),
            }),
        )
    } finally {
        rmSync(index, { force: true })
    }
}

export async function amendTree(
    env: FixEnv,
    dir: string,
    tree: string,
    files: Record<string, string>,
): Promise<string> {
    return await withIndex(env, dir, async (indexed) => {
        await indexed(['read-tree', tree])
        for (const [file, text] of Object.entries(files)) {
            const blob = await indexed(['hash-object', '-w', '--stdin'], text)
            const known = await indexed(['ls-tree', tree, '--', file])
            const mode = known.startsWith('100755') ? '100755' : '100644'
            await indexed([
                'update-index',
                '--add',
                '--cacheinfo',
                `${mode},${blob},${file}`,
            ])
        }
        return await indexed(['write-tree'])
    })
}
