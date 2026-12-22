import type { Ctx, ExecResult } from '../core/ctx.ts'
import { CI_ENV, type FixEnv } from './env.ts'
import { DEPS_HASH } from '../detectors/deps/nix-hash.ts'

export const FAKE_HASH = 'sha256-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA='
const GOT = /got:\s+(sha256-[A-Za-z0-9+/]+=*)/

export type StepResult = { ok: boolean; detail: string }

export type HashFiles = {
    read(file: string): Promise<string | null>
    write(file: string, text: string): Promise<void>
    build(): Promise<ExecResult>
}

export async function refreshNixHashes(
    at: HashFiles,
    files: string[],
): Promise<StepResult> {
    let refreshed = 0
    for (const file of files) {
        let text = await at.read(file)
        if (text === null)
            return { ok: false, detail: `${file} is not there any more` }
        const global = new RegExp(DEPS_HASH.source, 'g')
        let shift = 0
        for (const match of text.matchAll(global)) {
            const [whole, key, old] = match as unknown as [
                string,
                string,
                string,
            ]
            const start = (match.index as number) + shift
            const was = text
            const swap = (hash: string): string => {
                const next = whole.replace(old, hash)
                return `${was.slice(0, start)}${next}${was.slice(start + whole.length)}`
            }
            await at.write(file, swap(FAKE_HASH))
            const build = await at.build()
            const got = GOT.exec(`${build.stderr}\n${build.stdout}`)?.[1]
            if (!got) {
                await at.write(file, text)
                return {
                    ok: false,
                    detail:
                        build.code === 0 ?
                            `${file}: ${key} accepted the placeholder hash, so it does not pin the dependencies`
                        :   `${file}: nix build .#default failed without a hash to take:\n${build.stderr.trim().slice(-600)}`,
                }
            }
            text = swap(got)
            shift += text.length - was.length
            await at.write(file, text)
            if (got !== old) refreshed++
        }
    }
    return {
        ok: true,
        detail: `nix hash refreshed in ${refreshed} of ${files.length} files`,
    }
}

export async function runHashScript(
    ctx: Ctx,
    dir: string,
    argv: string[],
    timeoutMs: number,
    env?: Record<string, string>,
): Promise<StepResult> {
    const shown = argv.join(' ')
    const run = await ctx.exec(argv[0] as string, argv.slice(1), {
        cwd: dir,
        timeoutMs,
        ...(env ? { env } : {}),
    })
    if (run.code === 0)
        return {
            ok: true,
            detail: `the repository's own \`${shown}\` refreshed the nix hash`,
        }
    return {
        ok: false,
        detail: `the repository's own \`${shown}\` failed, so the hash is set by building with a placeholder instead:\n${`${run.stderr}\n${run.stdout}`.trim().slice(-600)}`,
    }
}

export function buildFlake(
    env: Pick<FixEnv, 'ctx'>,
    still: string,
    timeoutMs: number,
): Promise<ExecResult> {
    return env.ctx.exec(
        'nix',
        [
            'build',
            '--no-link',
            '--print-build-logs',
            '--no-accept-flake-config',
            '.#default',
        ],
        { cwd: still, env: CI_ENV, timeoutMs, group: true },
    )
}
