import { basename, join } from 'node:path'
import type { Ctx } from '../../core/ctx.ts'
import type { Recipe } from '../../core/recipe.ts'
import type { RawFinding } from '../../core/finding.ts'
import type { App } from '../../core/registry.ts'

export const NIX_HASH_STEP = '@maintain/nix-hash'
export const NIX_HASH_SCRIPT_STEP = '@maintain/nix-hash-script'
export const DEPS_HASH =
    /\b(outputHash|npmDepsHash|cargoHash|cargoSha256|vendorHash|vendorSha256|pnpmDepsHash)\s*=\s*"(sha256-[A-Za-z0-9+/]+=*)"/

export async function nixHashFiles(
    ctx: Ctx,
    app: App,
    files: string[],
): Promise<string[]> {
    const found: string[] = []
    for (const file of files.filter((f) => f.endsWith('.nix'))) {
        const text = await ctx.readFile(join(app.path, file))
        if (text !== null && DEPS_HASH.test(text)) found.push(file)
    }
    return found
}

const HASH_SCRIPT =
    /(?:refresh|update|bump|regen(?:erate)?|sync)[-_.:a-z]*hash|hash[-_.:a-z]*(?:refresh|update|bump)/i
const SCRIPT_NAME = /(?:nix|deps)[-_.:]+[-_.:a-z]*hash/i
const SCRIPT_DIRS = /^(?:(?:nix|scripts?|bin|tools|dev)\/)?[^/]+$/

export async function nixHashScript(
    ctx: Ctx,
    app: App,
    files: string[],
    targets: string[] = [],
): Promise<string[] | null> {
    const candidates = files
        .filter(
            (file) =>
                /\.(?:sh|bash)$/.test(file)
                && SCRIPT_DIRS.test(file)
                && HASH_SCRIPT.test(basename(file)),
        )
        .toSorted()
    let shell: string | undefined
    for (const file of candidates) {
        const text = (await ctx.readFile(join(app.path, file))) ?? ''
        if (
            targets.length === 0
            || targets.some((target) => text.includes(basename(target)))
        ) {
            shell = file
            break
        }
    }
    if (shell) return ['bash', shell]
    const manifest = await ctx.readFile(join(app.path, 'package.json'))
    if (manifest) {
        try {
            const scripts =
                (JSON.parse(manifest) as { scripts?: Record<string, string> })
                    .scripts ?? {}
            const name = Object.keys(scripts)
                .toSorted()
                .find((key) => HASH_SCRIPT.test(key) || SCRIPT_NAME.test(key))
            if (name)
                return [
                    files.some((f) => /^bun\.lockb?$/.test(f)) ? 'bun' : 'npm',
                    'run',
                    name,
                ]
        } catch {}
    }
    const just = files.find((file) => /^justfile$/i.test(file))
    const text = just ? await ctx.readFile(join(app.path, just)) : null
    const recipe = text
        ?.split('\n')
        .map((line) => /^([A-Za-z][\w-]*)\s*(?:[^:=\n]*):(?!=)/.exec(line)?.[1])
        .find((name) => name && HASH_SCRIPT.test(name))
    return recipe ? ['just', recipe] : null
}

export function withHashScript(
    recipe: Recipe,
    script: string[] | null,
): Recipe {
    if (!script) return recipe
    const at = recipe.commands.findIndex((c) => c[0] === NIX_HASH_STEP)
    if (at < 0) return recipe
    return {
        ...recipe,
        commands: recipe.commands.toSpliced(at, 0, [
            NIX_HASH_SCRIPT_STEP,
            ...script,
        ]),
    }
}

export function withNixHash(recipe: Recipe, nixFiles: string[]): Recipe {
    if (nixFiles.length === 0) return recipe
    return {
        ...recipe,
        commands: [...recipe.commands, [NIX_HASH_STEP, ...nixFiles]],
        allowedPaths: [...recipe.allowedPaths, ...nixFiles],
    }
}

export async function refreshingNixHash(
    ctx: Ctx,
    app: App,
    files: string[],
    findings: RawFinding[],
): Promise<RawFinding[]> {
    if (!findings.some((finding) => finding.recipe)) return findings
    const nixFiles = await nixHashFiles(ctx, app, files)
    const script =
        nixFiles.length > 0 ?
            await nixHashScript(ctx, app, files, nixFiles)
        :   null
    return findings.map((finding) =>
        finding.recipe ?
            {
                ...finding,
                recipe: withHashScript(
                    withNixHash(finding.recipe, nixFiles),
                    script,
                ),
            }
        :   finding,
    )
}
