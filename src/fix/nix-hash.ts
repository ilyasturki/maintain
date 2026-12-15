import { join } from 'node:path'
import { readFile, writeFile } from 'node:fs/promises'
import type { Ctx } from '../core/ctx.ts'
import { DEPS_HASH } from '../detectors/deps/nix-hash.ts'

export const FAKE_HASH = 'sha256-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA='
const GOT = /got:\s+(sha256-[A-Za-z0-9+/]+=*)/

export type StepResult = { ok: boolean; detail: string }

export async function refreshNixHashes(
    ctx: Ctx,
    dir: string,
    files: string[],
    timeoutMs: number,
    env?: Record<string, string>,
): Promise<StepResult> {
    let refreshed = 0
    for (const file of files) {
        const path = join(dir, file)
        let text = await readFile(path, 'utf8')
        const global = new RegExp(DEPS_HASH.source, 'g')
        for (const match of text.matchAll(global)) {
            const [whole, key, old] = match as unknown as [
                string,
                string,
                string,
            ]
            const faked = whole.replace(old, FAKE_HASH)
            await writeFile(path, text.replace(whole, faked))
            const build = await ctx.exec(
                'nix',
                ['build', '--no-link', '--print-build-logs', '.#default'],
                { cwd: dir, timeoutMs, ...(env ? { env } : {}) },
            )
            const got = GOT.exec(`${build.stderr}\n${build.stdout}`)?.[1]
            if (!got) {
                await writeFile(path, text)
                return {
                    ok: false,
                    detail:
                        build.code === 0 ?
                            `${file}: ${key} accepted the placeholder hash, so it does not pin the dependencies`
                        :   `${file}: nix build .#default failed without a hash to take:\n${build.stderr.trim().slice(-600)}`,
                }
            }
            text = text.replace(whole, whole.replace(old, got))
            await writeFile(path, text)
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
