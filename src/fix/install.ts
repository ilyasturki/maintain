import { join } from 'node:path'
import type { Ctx } from '../core/ctx.ts'
import {
    type ProofRun,
    appFolder,
    inFolder,
    missingIn,
    runProof,
    usesBun,
} from './proof.ts'

type Way = string[][]

const NPM_LOOSE = [
    'npm',
    'install',
    '--no-package-lock',
    '--no-audit',
    '--no-fund',
]
const BUN_LOOSE = ['bun', 'install', '--no-save']

export const INSTALL_WAYS: { lock: string; ways: Way }[] = [
    {
        lock: 'bun.lock',
        ways: [['bun', 'install', '--frozen-lockfile'], BUN_LOOSE],
    },
    {
        lock: 'bun.lockb',
        ways: [['bun', 'install', '--frozen-lockfile'], BUN_LOOSE],
    },
    {
        lock: 'pnpm-lock.yaml',
        ways: [
            ['pnpm', 'install', '--frozen-lockfile'],
            ['pnpm', 'install', '--no-lockfile'],
        ],
    },
    {
        lock: 'yarn.lock',
        ways: [['yarn', 'install', '--frozen-lockfile']],
    },
    { lock: 'package-lock.json', ways: [['npm', 'ci']] },
]

const venv = (what: string): string[] => [
    'sh',
    '-c',
    `python3 -m venv .venv && .venv/bin/pip install -q ${what}`,
]

const EVERY_FILE =
    '{package.json,go.mod,Cargo.toml,pyproject.toml,requirements.txt,*lock*}'

function hasPackages(text: string | null): boolean {
    try {
        const pkg = JSON.parse(text ?? '{}') as Record<string, unknown>
        return (
            Boolean(pkg.workspaces)
            || ['dependencies', 'devDependencies', 'optionalDependencies'].some(
                (group) =>
                    Object.keys((pkg[group] as object | undefined) ?? {}).length
                    > 0,
            )
        )
    } catch {
        return false
    }
}

export async function installWays(
    ctx: Ctx,
    root: string,
    stacks: readonly string[] = [],
): Promise<Way[]> {
    const present = new Set(await ctx.glob(EVERY_FILE, root))
    const found: Way[] = []
    if (present.has('package.json')) {
        const locked = INSTALL_WAYS.find((entry) => present.has(entry.lock))
        const text = await ctx.readFile(join(root, 'package.json'))
        const fallbacks =
            (await usesBun(ctx, root, stacks)) ?
                [BUN_LOOSE, NPM_LOOSE]
            :   [NPM_LOOSE, BUN_LOOSE]
        if (locked || hasPackages(text))
            found.push([...(locked?.ways ?? []), ...fallbacks])
    }
    if (present.has('uv.lock')) found.push([['uv', 'sync', '--frozen']])
    else if (present.has('requirements.txt'))
        found.push([venv('-r requirements.txt pytest')])
    else if (present.has('pyproject.toml') && !present.has('poetry.lock'))
        found.push([venv('-e . pytest')])
    if (present.has('go.mod')) found.push([['go', 'mod', 'download']])
    if (present.has('Cargo.toml')) found.push([['cargo', 'fetch']])
    return found
}

const programOf = (argv: string[]): string =>
    argv[0] === 'sh' ? 'python3' : (argv[0] as string)

export type Installed = ProofRun & { missing: string | null }

export async function installDependencies(
    ctx: Ctx,
    cwd: string,
    timeoutMs: number,
    stacks: readonly string[] = [],
    from = cwd,
): Promise<Installed | null> {
    const folder = await appFolder(ctx, from)
    const all = await installWays(ctx, join(from, folder), stacks)
    let last: Installed | null = null
    for (const ways of all) {
        last = null
        let missing: string | null = null
        const tried = new Set<string>()
        for (const argv of ways) {
            const key = argv.join(' ')
            if (tried.has(key)) continue
            tried.add(key)
            const run = await runProof(
                ctx,
                {
                    argv: inFolder(folder, argv),
                    strength: 'none',
                    source: 'detected',
                },
                cwd,
                timeoutMs,
            )
            const program = programOf(argv)
            if (missingIn(run.output) === program) {
                missing ??= program
                continue
            }
            // The first failure says what is wrong with the app's own way.
            if (run.ok || !last) last = { ...run, missing: null }
            if (run.ok) break
        }
        last ??= {
            ok: false,
            code: null,
            timedOut: false,
            output: `${missing} is not on this computer`,
            passed: null,
            warnings: 0,
            durationMs: 0,
            missing,
        }
        if (!last.ok) return last
    }
    return last
}
