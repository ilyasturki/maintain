import { join } from 'node:path'
import type { Ctx } from '../core/ctx.ts'
import { CI_ENV } from './env.ts'

export const proofFocus = (finding: {
    kind: string
    evidence: unknown
}): 'nix' | undefined =>
    (
        finding.kind === 'flake-input-stale'
        || finding.kind === 'nix-hash-stale'
        || (finding.kind === 'update-branch-red'
            && (finding.evidence as { cause?: unknown } | null)?.cause
                === 'nix-hash')
    ) ?
        'nix'
    :   undefined

export type Strength = 'strong' | 'weak' | 'none'

export type ProofCommand = {
    argv: string[]
    source: 'config' | 'detected'
    strength: Strength
    note?: string
}

export type ProofRun = {
    ok: boolean
    code: number | null
    timedOut: boolean
    output: string
    passed: number | null
    warnings: number
    durationMs: number
}

const TEST_FILE =
    /(^|\/)(tests?|__tests__|spec)\/|\.(test|spec)\.[cm]?[jt]sx?$|_test\.(go|py|rs)$|(^|\/)test_[^/]*\.py$/

export function isTestFile(path: string): boolean {
    return TEST_FILE.test(path)
}

type Pkg = { scripts?: Record<string, string> }

const TEST_GLOBS = [
    '**/*.test.*',
    '**/*.spec.*',
    '**/*_test.go',
    '**/test_*.py',
    '**/*_test.py',
    'tests/**',
    'test/**',
]

async function hasTests(ctx: Ctx, root: string): Promise<boolean> {
    for (const pattern of TEST_GLOBS) {
        const files = await ctx.glob(pattern, root)
        if (
            files.some(
                (file) => !file.includes('node_modules/') && isTestFile(file),
            )
        )
            return true
    }
    return false
}

async function importsBunTest(ctx: Ctx, root: string): Promise<boolean> {
    for (const pattern of TEST_GLOBS.slice(0, 2)) {
        for (const file of (await ctx.glob(pattern, root)).slice(0, 5)) {
            if (file.includes('node_modules/')) continue
            const text = await ctx.readFile(join(root, file))
            if (text && /from\s+['"]bun:test['"]/.test(text)) return true
        }
    }
    return false
}

const ROOTS =
    '{package.json,flake.nix,go.mod,Cargo.toml,pyproject.toml,requirements.txt,index.html}'

export async function appFolder(ctx: Ctx, root: string): Promise<string> {
    if ((await ctx.glob(ROOTS, root)).length > 0) return ''
    const nested = await ctx.glob(`*/${ROOTS}`, root)
    const folders = new Set(nested.map((file) => file.split('/')[0] as string))
    return folders.size === 1 ? ([...folders][0] as string) : ''
}

export async function usesBun(
    ctx: Ctx,
    root: string,
    stacks: readonly string[] = [],
): Promise<boolean> {
    const present = new Set(
        await ctx.glob('{bunfig.toml,*lock*,npm-shrinkwrap.json}', root),
    )
    if (present.has('bun.lock') || present.has('bun.lockb')) return true
    if (
        present.has('package-lock.json')
        || present.has('pnpm-lock.yaml')
        || present.has('yarn.lock')
    )
        return false
    const text = await ctx.readFile(join(root, 'package.json'))
    return (
        stacks.includes('bun')
        || present.has('bunfig.toml')
        || /\bbun\b/.test(text ?? '')
        || (await importsBunTest(ctx, root))
    )
}

const PYTEST = [
    'sh',
    '-c',
    'if [ -x .venv/bin/python ]; then exec .venv/bin/python -m pytest; else exec pytest; fi',
]

export async function buildCommand(
    ctx: Ctx,
    dir: string,
    stacks: readonly string[] = [],
): Promise<ProofCommand | null> {
    const folder = await appFolder(ctx, dir)
    const root = join(dir, folder)
    let pkg: Pkg = {}
    try {
        pkg = JSON.parse(
            (await ctx.readFile(join(root, 'package.json'))) ?? '{}',
        ) as Pkg
    } catch {}
    if (!pkg.scripts?.build) return null
    const run = (await usesBun(ctx, root, stacks)) ? 'bun' : 'npm'
    return {
        argv: inFolder(folder, [run, 'run', 'build']),
        source: 'detected',
        strength: 'weak',
    }
}

export async function detectProof(
    ctx: Ctx,
    dir: string,
    configured?: string[],
    stacks: readonly string[] = [],
    focus?: 'nix',
): Promise<ProofCommand> {
    if (configured)
        return { argv: configured, source: 'config', strength: 'strong' }
    const folder = await appFolder(ctx, dir)
    const found = await proofIn(ctx, join(dir, folder), stacks, focus)
    return found.argv.length > 0 ?
            { ...found, argv: inFolder(folder, found.argv) }
        :   found
}

async function proofIn(
    ctx: Ctx,
    root: string,
    stacks: readonly string[],
    focus?: 'nix',
): Promise<ProofCommand> {
    const present = new Set(
        await ctx.glob(
            '{package.json,flake.nix,go.mod,Cargo.toml,pyproject.toml,pytest.ini,setup.cfg,requirements.txt}',
            root,
        ),
    )
    const tests = await hasTests(ctx, root)
    const candidates: ProofCommand[] = []
    const detected = (
        argv: string[],
        strength: Strength,
        note?: string,
    ): void => {
        candidates.push({
            argv,
            source: 'detected',
            strength,
            ...(note ? { note } : {}),
        })
    }
    if (present.has('package.json')) {
        const text = await ctx.readFile(join(root, 'package.json'))
        let pkg: Pkg = {}
        try {
            pkg = JSON.parse(text ?? '{}') as Pkg
        } catch {}
        const scripts = pkg.scripts ?? {}
        const bun = await usesBun(ctx, root, stacks)
        const run = bun ? ['bun', 'run'] : ['npm', 'run']
        if (scripts.check)
            detected(
                [...run, 'check'],
                /test|vitest|jest/.test(scripts.check) || tests ?
                    'strong'
                :   'weak',
            )
        if (scripts.test) detected([...run, 'test'], 'strong')
        else if (bun && tests) detected(['bun', 'test'], 'strong')
        if (scripts.build) detected([...run, 'build'], 'weak')
        else if (scripts.lint) detected([...run, 'lint'], 'weak')
    }
    if (present.has('flake.nix')) {
        const text = (await ctx.readFile(join(root, 'flake.nix'))) ?? ''
        const hasChecks = /(?:^|[\s.;{])checks\s*(?:\.|=)/m.test(text)
        const hasDefault =
            /(?:^|[\s.;{])(?:packages|defaultPackage)\s*(?:\.|=)/m.test(text)
        if (hasChecks)
            detected(
                ['nix', 'flake', 'check'],
                'strong',
                'the flake defines checks',
            )
        else if (hasDefault)
            detected(
                ['nix', 'build', '--no-link', '.#default'],
                focus === 'nix' ? 'strong' : 'weak',
                'the flake defines no checks, so this builds its default package',
            )
        else
            detected(
                ['nix', 'flake', 'check'],
                'weak',
                'the flake defines neither checks nor a default package, so a pass shows little',
            )
    }
    if (present.has('go.mod'))
        detected(
            tests ? ['go', 'test', './...'] : ['go', 'build', './...'],
            tests ? 'strong' : 'weak',
        )
    if (present.has('Cargo.toml'))
        detected(['cargo', 'test'], tests ? 'strong' : 'weak')
    if (
        present.has('pyproject.toml')
        || present.has('pytest.ini')
        || present.has('setup.cfg')
        || present.has('requirements.txt')
    )
        if (tests) detected(PYTEST, 'strong')
    const nix = candidates.find((c) => c.argv[0] === 'nix')
    if (focus === 'nix' && nix) return nix
    return (
        candidates.find((c) => c.strength === 'strong')
        ?? candidates[0] ?? { argv: [], source: 'detected', strength: 'none' }
    )
}

export function parseCounts(output: string): number | null {
    const sum = (re: RegExp): number | null => {
        let total = 0
        let found = false
        for (const match of output.matchAll(re)) {
            total += Number(match[1])
            found = true
        }
        return found ? total : null
    }
    return (
        sum(/^\s*(\d+) pass\s*$/gm)
        ?? sum(/test result: \w+\. (\d+) passed/g)
        ?? sum(/^Tests:\s+(?:\d+ failed, )?(\d+) passed/gm)
        ?? sum(/^\s*Tests\s+(?:\d+ failed \| )?(\d+) passed/gm)
        ?? sum(/=+ (?:\d+ failed, )?(\d+) passed/g)
    )
}

const FAILED_COUNTS = [
    /^\s*(\d+) fail\s*$/gm,
    /test result: \w+\. \d+ passed; (\d+) failed/g,
    /^Tests:\s+(\d+) failed/gm,
    /^\s*Tests\s+(\d+) failed/gm,
    /=+ (\d+) failed/g,
    /^# fail (\d+)/gm,
]

const FAILED_LINE =
    /^\s*(?:\(fail\)|✗|✖|✕|×|not ok|FAIL(?:ED)?\b|--- FAIL|●|test .+ \.\.\. FAILED$|.*\berror\b)/i

const failedLines = (output: string): Set<string> =>
    new Set(
        output
            .split('\n')
            .filter((line) => FAILED_LINE.test(line))
            .map((line) => line.replace(/\d+(\.\d+)?/g, 'N').trim()),
    )

function failedCount(output: string): number | null {
    for (const pattern of FAILED_COUNTS) {
        const found = [...output.matchAll(pattern)]
        if (found.length > 0)
            return found.reduce((n, match) => n + Number(match[1]), 0)
    }
    return null
}

// What fails after a change that did not fail before it, null when nothing does.
export function worsened(before: ProofRun, after: ProofRun): string | null {
    if (after.ok) return null
    if (after.timedOut && !before.timedOut) return 'it no longer ends'
    if (before.passed !== null && (after.passed ?? 0) < before.passed)
        return `fewer tests pass than before (${after.passed ?? 0} against ${before.passed})`
    const [was, is] = [failedCount(before.output), failedCount(after.output)]
    if (was !== null && is !== null && is > was)
        return `more tests fail than before (${is} against ${was})`
    const known = failedLines(before.output)
    const fresh = [...failedLines(after.output)].find(
        (line) => !known.has(line),
    )
    return fresh ? `new: ${fresh}` : null
}

export function countWarnings(output: string): number {
    return output.split('\n').filter((line) => /\bwarn(ing)?\b/i.test(line))
        .length
}

export function tail(text: string, lines = 30): string {
    return text.trimEnd().split('\n').slice(-lines).join('\n')
}

export async function runProof(
    ctx: Ctx,
    command: ProofCommand,
    cwd: string,
    timeoutMs: number,
): Promise<ProofRun> {
    const started = ctx.now().getTime()
    const result = await ctx.exec(
        command.argv[0] as string,
        command.argv.slice(1),
        {
            cwd,
            env: CI_ENV,
            timeoutMs,
            group: true,
        },
    )
    const output = `${result.stdout}\n${result.stderr}`
    return {
        ok: result.code === 0 && !result.timedOut,
        code: result.code,
        timedOut: result.timedOut,
        output,
        passed: parseCounts(output),
        warnings: countWarnings(output),
        durationMs: ctx.now().getTime() - started,
    }
}

const IN_FOLDER = 'cd "$0" && exec "$@"'

export const inFolder = (folder: string, argv: string[]): string[] =>
    folder ? ['sh', '-c', IN_FOLDER, folder, ...argv] : argv

export const programOf = (cmd: string, args: readonly string[]): string =>
    args[1] === IN_FOLDER ? (args[3] ?? cmd) : cmd

export function displayCommand(argv: string[]): string {
    if (argv[2] === IN_FOLDER) return displayCommand(argv.slice(4))
    return argv[0] === 'sh' && argv[1] === '-c' && argv.length === 3 ?
            (argv[2] as string)
        :   argv.join(' ')
}

const NO_PROGRAM =
    /execvp ([\w.+-]+): No such file|(?:^|[\s:])([\w.+-]+): (?:command )?not found\s*$|Executable not found in \$PATH: "([\w.+-]+)"/m

export function missingIn(output: string): string | null {
    const found = NO_PROGRAM.exec(output)
    return found?.[1] ?? found?.[2] ?? found?.[3] ?? null
}
