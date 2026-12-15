import { join } from 'node:path'
import type { Ctx } from '../../core/ctx.ts'
import type { Recipe } from '../../core/recipe.ts'
import type { RawFinding } from '../../core/finding.ts'
import type { App } from '../../core/registry.ts'

export const NIX_HASH_STEP = '@maintain/nix-hash'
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
    return findings.map((finding) =>
        finding.recipe ?
            { ...finding, recipe: withNixHash(finding.recipe, nixFiles) }
        :   finding,
    )
}
