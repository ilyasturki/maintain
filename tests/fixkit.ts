import type { Proof } from '../src/core/attempts.ts'
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
    type Ctx,
    type ExecOptions,
    type ExecResult,
    realCtx,
} from '../src/core/ctx.ts'
import { type Db, openHome } from '../src/core/db.ts'
import type { Detector } from '../src/core/detector.ts'
import type { Recipe } from '../src/core/recipe.ts'
import type { Mode } from '../src/core/types.ts'
import { addApp, setMode, type App, listApps } from '../src/core/registry.ts'
import { scan } from '../src/core/scan.ts'
import type { FixEnv } from '../src/fix/env.ts'
import { type Home, type Repo, git, makeHome, makeRepo } from './kit.ts'

const fixture = (name: string): string =>
    readFileSync(join(import.meta.dirname, 'fixtures/agent', name), 'utf8')

export type GhCall = { args: string[]; cwd?: string }
export type GhHandler = (call: GhCall) => ExecResult | Promise<ExecResult>

export const ok = (stdout = ''): ExecResult => ({
    code: 0,
    stdout,
    stderr: '',
    timedOut: false,
})
export const fail = (stderr: string): ExecResult => ({
    code: 1,
    stdout: '',
    stderr,
    timedOut: false,
})

export type Clock = { at: Date }

export type Hooks = {
    afterExec?: (cmd: string, args: readonly string[]) => void
}

export function hybridCtx(
    clock: Clock,
    gh: GhHandler,
    calls: GhCall[],
    hooks: Hooks,
): Ctx {
    const real = realCtx({ quiet: true })
    return {
        ...real,
        now: () => new Date(clock.at),
        async exec(cmd: string, args: readonly string[], opts?: ExecOptions) {
            if (cmd === 'gh') {
                const call = { args: [...args], cwd: opts?.cwd }
                calls.push(call)
                return gh(call)
            }
            const result = await real.exec(cmd, args, opts)
            hooks.afterExec?.(cmd, args)
            return result
        },
    }
}

export const VERSION_RECIPE: Recipe = {
    commands: [['sh', '-c', 'cp latest.txt VERSION']],
    allowedPaths: ['VERSION'],
}

export function staleVersion(
    recipe: Recipe = VERSION_RECIPE,
    fix: 'deterministic' | 'agent' = 'deterministic',
    cls = 'patch',
): Detector {
    return {
        id: 'deps/outdated',
        watcher: 'deps',
        title: 'VERSION is behind latest.txt',
        applies: () => true,
        async run(app, ctx) {
            const version = await ctx.readFile(join(app.path, 'VERSION'))
            const latest = await ctx.readFile(join(app.path, 'latest.txt'))
            if (version === null || latest === null || version === latest)
                return []
            return [
                {
                    kind: 'outdated',
                    subject: 'VERSION',
                    severity: 'medium',
                    title: 'VERSION is behind latest.txt',
                    detail: `VERSION says ${version.trim()} but latest.txt says ${latest.trim()}.`,
                    evidence: { class: cls },
                    fix,
                    ...(fix === 'deterministic' ? { recipe } : {}),
                },
            ]
        },
    }
}

export const noLicense: Detector = {
    id: 'hygiene/no-license',
    watcher: 'hygiene',
    title: 'Repository has a LICENSE',
    applies: () => true,
    async run(app, ctx) {
        const files = await ctx.glob('LICENSE', app.path)
        if (files.length > 0) return []
        return [
            {
                kind: 'no-license',
                subject: 'LICENSE',
                severity: 'medium',
                title: 'No LICENSE at the repository root',
                detail: 'There is no LICENSE file.',
                evidence: null,
                fix: 'none',
            },
        ]
    },
}

export const TEST_SH = `#!/bin/sh
[ -f VERSION ] || exit 1
n=$(cat tests/passing.txt)
echo " $n pass"
`

export const BASE_FILES: Record<string, string> = {
    'README.md': '# app\n',
    LICENSE: 'MIT\n',
    VERSION: '1.0.0\n',
    'latest.txt': '1.0.1\n',
    'test.sh': TEST_SH,
    'tests/passing.txt': '3\n',
    'tests/a.test.js': "test('a', () => {})\n",
    '.maintain.toml': '[verify]\ncommand = "sh test.sh"\n',
}

export type World = {
    home: Home
    db: Db
    repo: Repo
    ctx: Ctx
    clock: Clock
    gh: { calls: GhCall[]; handler: GhHandler }
    hooks: Hooks
    env: FixEnv
    app: App
    stub: { dir: string; bin: string; mode(name: string, edit?: string): void }
    detectors: Detector[]
    withRemote(): void
    scanAll(): Promise<void>
    findingId(detector?: string): string
    owner(): string
    // Where the tool keeps what it prepared: its own copy, never the owner's folder.
    kept(): string
    online(file: string, branch?: string): string
    cleanup(): void
}

export type WorldOptions = {
    files?: Record<string, string | Uint8Array>
    detectors?: Detector[]
    remote?: boolean
    config?: string
    globalConfig?: string
    mode?: Mode | null
    ownerCheckedOut?: boolean
    name?: string
}

export async function makeWorld(options: WorldOptions = {}): Promise<World> {
    const home = makeHome()
    mkdirSync(join(home.path, 'state'), { recursive: true })
    const files = { ...BASE_FILES, ...options.files }
    if (options.config !== undefined) files['.maintain.toml'] = options.config
    const repo = makeRepo({ files, remote: true, name: options.name })
    if (options.globalConfig !== undefined) {
        mkdirSync(join(home.path, 'config'), { recursive: true })
        writeFileSync(
            join(home.path, 'config', 'config.toml'),
            options.globalConfig,
        )
    }
    const db = openHome(join(home.path, 'state'))
    const clock: Clock = { at: new Date('2026-06-01T10:00:00.000Z') }
    const calls: GhCall[] = []
    const gh = {
        calls,
        handler: ((): ExecResult => fail('gh is not faked here')) as GhHandler,
    }
    const hooks: Hooks = {}
    const ctx = hybridCtx(clock, (call) => gh.handler(call), calls, hooks)
    const { app: chosen } = await addApp(db, ctx, repo.path)
    const added =
        options.mode === null ?
            chosen
        :   setMode(db, ctx, chosen, options.mode ?? 'auto')
    if (!options.ownerCheckedOut) repo.git('checkout', '-q', '-b', 'wip')
    const stubDir = join(home.path, 'stub')
    mkdirSync(stubDir)
    const bin = join(stubDir, 'claude')
    writeFileSync(
        bin,
        `#!/bin/sh
d=$(dirname "$0")
case "$1 $2" in
  "-p /usage") exit 1 ;;
esac
case "$1" in
  --version) echo "stub 1.0"; exit 0 ;;
  auth)
    if [ -f "$d/signed-out" ]; then echo '{"loggedIn":false}'; exit 1; fi
    echo '{"loggedIn":true,"authMethod":"claude.ai"}'; exit 0 ;;
esac
mode=$(cat "$d/mode" 2>/dev/null || echo success)
echo "$@" > "$d/last-args"
if [ -f "$d/edit.sh" ]; then sh "$d/edit.sh"; fi
case "$mode" in
  timeout) sleep 30 ;;
  limit) cat "$d/limited.json"; exit 1 ;;
esac
cat "$d/$mode.json"
`,
    )
    chmodSync(bin, 0o755)
    for (const name of [
        'success',
        'cannot_fix',
        'limited',
        'invalid',
        'needs_human_denied',
    ])
        writeFileSync(
            join(stubDir, `${name}.json`),
            fixture(`${name}.jsonl`).replace(
                '"structured_output":{',
                '$&"touches":{"money":"no","people":"no"},',
            ),
        )
    const detectors = options.detectors ?? [staleVersion(), noLicense]
    const world: World = {
        home,
        db,
        repo,
        ctx,
        clock,
        gh,
        hooks,
        app: added,
        detectors,
        stub: {
            dir: stubDir,
            bin,
            mode(name, edit) {
                writeFileSync(join(stubDir, 'mode'), name)
                if (edit === undefined)
                    writeFileSync(join(stubDir, 'edit.sh'), '')
                else writeFileSync(join(stubDir, 'edit.sh'), edit)
            },
        },
        env: {
            db,
            ctx,
            home: join(home.path, 'state'),
            configDir: join(home.path, 'config'),
            detectors,
            claudeBin: bin,
            sandbox: false,
            allowUnsandboxed: true,
            sleep: async () => {},
            checksPollMs: 1,
            checksDeadlineMs: 50,
        },
        withRemote() {
            db.query('UPDATE apps SET remote = ? WHERE id = ?').run(
                'TEST/app',
                added.id,
            )
            world.app = { ...world.app, remote: 'TEST/app' }
        },
        async scanAll() {
            await scan(db, ctx, [world.app], { detectors })
        },
        findingId(detector = 'deps/outdated') {
            const row = db
                .query<{ id: string }, [string]>(
                    'SELECT id FROM findings WHERE detector = ? LIMIT 1',
                )
                .get(detector)
            if (!row) throw new Error('no finding')
            return row.id
        },
        owner() {
            return snapshot(repo.path)
        },
        kept() {
            const now = listApps(db).find((a) => a.id === added.id)
            return (now ?? added).path
        },
        online(file, branch = 'main') {
            return git(repo.remotePath as string, 'show', `${branch}:${file}`)
        },
        cleanup() {
            db.close()
            repo.cleanup()
            home.cleanup()
        },
    }
    if (options.remote) world.withRemote()
    return world
}

export function snapshot(path: string): string {
    return [
        git(path, 'status', '--porcelain'),
        git(path, 'for-each-ref'),
        git(path, 'rev-parse', 'HEAD'),
        git(path, 'worktree', 'list', '--porcelain'),
    ].join('\n---\n')
}

export function branches(path: string, prefix = 'maintain/'): string[] {
    return git(
        path,
        'for-each-ref',
        '--format=%(refname:short)',
        `refs/heads/${prefix}`,
    )
        .split('\n')
        .filter(Boolean)
}

export function proofNames(db: Db, findingId: string): Proof[] {
    const row = db
        .query<{ proofs: string }, [string]>(
            'SELECT proofs FROM attempts WHERE finding_id = ? ORDER BY n DESC LIMIT 1',
        )
        .get(findingId)
    return row ? (JSON.parse(row.proofs) as Proof[]) : []
}

export function eventActions(db: Db, findingId: string): string[] {
    return db
        .query<{ action: string }, [string]>(
            'SELECT action FROM events WHERE finding_id = ? ORDER BY id',
        )
        .all(findingId)
        .map((r) => r.action)
}

export function fakeSecret(): string {
    return ['AK', 'IA', 'ABCDEFGHIJKLMNOP'].join('')
}

export function fakeGithub(
    world: World,
    options: { checks?: string; ci?: string; existing?: boolean } = {},
): { merged: string[]; created: string[]; edited: string[] } {
    const bare = world.repo.remotePath as string
    const state = {
        merged: [] as string[],
        created: [] as string[],
        edited: [] as string[],
        head: '',
    }
    world.gh.handler = ({ args }) => {
        const [group, action] = args
        const arg = (name: string): string =>
            args[args.indexOf(name) + 1] as string
        if (group === 'pr' && action === 'create' && options.existing) {
            state.head = arg('--head')
            return fail(
                `a pull request for branch "${state.head}" into branch "main" already exists:\nhttps://github.com/TEST/app/pull/9`,
            )
        }
        if (group === 'pr' && action === 'edit') {
            state.edited.push(args[2] as string)
            return ok()
        }
        if (group === 'pr' && action === 'create') {
            state.head = arg('--head')
            state.created.push(state.head)
            return ok(
                `https://github.com/TEST/app/pull/${state.created.length}\n`,
            )
        }
        if (group === 'pr' && action === 'checks')
            return ok(
                options.checks
                    ?? JSON.stringify([{ bucket: 'pass', state: 'SUCCESS' }]),
            )
        if (group === 'pr' && action === 'merge') {
            const sha = git(bare, 'rev-parse', `refs/heads/${state.head}`)
            git(bare, 'update-ref', 'refs/heads/main', sha)
            git(bare, 'update-ref', '-d', `refs/heads/${state.head}`)
            state.merged.push(sha)
            return ok()
        }
        if (group === 'pr' && action === 'close') {
            git(bare, 'update-ref', '-d', `refs/heads/${state.head}`)
            return ok()
        }
        if (group === 'pr' && action === 'view' && args.includes('url,state'))
            return ok(
                JSON.stringify({
                    url: 'https://github.com/TEST/app/pull/9',
                    state: 'OPEN',
                }),
            )
        if (group === 'pr' && action === 'view')
            return ok(
                JSON.stringify({
                    mergeCommit: { oid: state.merged.at(-1) },
                    state: 'MERGED',
                }),
            )
        if (group === 'run' && action === 'list') return ok(options.ci ?? '[]')
        return fail(`unfaked gh ${args.join(' ')}`)
    }
    return state
}
