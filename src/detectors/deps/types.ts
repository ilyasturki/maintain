import type { Ctx } from '../../core/ctx.ts'
import type { App } from '../../core/registry.ts'
import type { Recipe } from '../../core/recipe.ts'

export type Release = { version: string; releasedAt: string | null }

export type Pkg = {
    name: string
    current: string
    group: string
    range: string | null
    releases: Release[]
    latest: string
    inRange?: (version: string) => boolean
}

export type Entry = {
    name: string
    group: string
    range: string | null
    current: string
    target: string
    inRange: boolean
}

export type Manifest = {
    path: string
    ecosystem: 'npm' | 'go' | 'rust' | 'python'
    packages: Pkg[]
    recipe(entries: Entry[]): Recipe
}

export type Collector = (
    app: App,
    ctx: Ctx,
    files: string[],
) => Promise<Manifest[]>

export async function mapPool<T, R>(
    items: readonly T[],
    limit: number,
    fn: (item: T) => Promise<R>,
): Promise<R[]> {
    const results: R[] = Array.from({ length: items.length })
    let next = 0
    const worker = async (): Promise<void> => {
        while (next < items.length) {
            const index = next++
            results[index] = await fn(items[index]!)
        }
    }
    await Promise.all(
        Array.from({ length: Math.min(limit, items.length) }, worker),
    )
    return results
}
