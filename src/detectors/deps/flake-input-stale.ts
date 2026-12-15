import { isFlakeInput } from '../../core/names.ts'
import { join } from 'node:path'
import type { Detector } from '../../core/detector.ts'
import type { RawFinding } from '../../core/finding.ts'
import { resolveDepsConfig } from '../../core/policy.ts'
import type { Recipe } from '../../core/recipe.ts'
import type { Json } from '../../core/types.ts'
import { ageInDays } from './cooldown.ts'
import { dirOf, inRepo, filesNamed, repoFiles } from './files.ts'
import { refreshingNixHash } from './nix-hash.ts'

type LockNode = {
    locked?: {
        lastModified?: number
        rev?: string
        type?: string
        owner?: string
        repo?: string
        url?: string
        path?: string
        host?: string
    }
}

type FlakeLock = {
    root?: string
    nodes?: Record<string, LockNode & { inputs?: Record<string, unknown> }>
}

const NINETY_DAYS = 90

type Inputs = Record<string, string | string[]>

function followed(
    nodes: NonNullable<FlakeLock['nodes']>,
    root: string,
    path: string[],
): string | null {
    let key: string | null = root
    for (const name of path) {
        const next: string | string[] | undefined = (
            nodes[key]?.inputs as Inputs | undefined
        )?.[name]
        key =
            typeof next === 'string' ? next
            : Array.isArray(next) ? followed(nodes, root, next)
            : null
        if (!key) return null
    }
    return key
}

function targetOf(
    nodes: NonNullable<FlakeLock['nodes']>,
    root: string,
    target: string | string[] | undefined,
): string | null {
    if (typeof target === 'string') return target
    return Array.isArray(target) ? followed(nodes, root, target) : null
}

function broughtBy(
    nodes: NonNullable<FlakeLock['nodes']>,
    root: string,
    direct: Inputs,
): Map<string, string> {
    const owner = new Map<string, string>()
    const directKeys = new Set(
        Object.values(direct).flatMap((target) => {
            const key = targetOf(nodes, root, target)
            return key ? [key] : []
        }),
    )
    for (const input of Object.keys(direct).toSorted()) {
        const start = targetOf(nodes, root, direct[input])
        const queue = start ? [start] : []
        const seen = new Set(queue)
        while (queue.length > 0) {
            const key = queue.shift() as string
            const inputs = (nodes[key]?.inputs ?? {}) as Inputs
            for (const child of Object.values(inputs)) {
                const next = targetOf(nodes, root, child)
                if (!next || seen.has(next)) continue
                seen.add(next)
                queue.push(next)
                if (!directKeys.has(next) && !owner.has(next))
                    owner.set(next, input)
            }
        }
    }
    return owner
}

function inputUrl(locked: NonNullable<LockNode['locked']>): string | null {
    switch (locked.type) {
        case 'github':
            return `github:${locked.owner}/${locked.repo}`
        case 'gitlab':
            return `gitlab:${locked.owner}/${locked.repo}`
        case 'sourcehut':
            return `sourcehut:${locked.owner}/${locked.repo}`
        case 'git':
        case 'tarball':
            return locked.url ?? null
        case 'path':
            return locked.path ?? null
        default:
            return locked.url ?? null
    }
}

export function flakeUpdateRecipe(lockDir: string, input: string): Recipe {
    return {
        commands: [
            lockDir === '' ?
                ['nix', 'flake', 'update', input]
            :   ['nix', 'flake', 'update', input, '--flake', lockDir],
        ],
        network: true,
        allowedPaths: [inRepo(lockDir, 'flake.lock')],
    }
}

export const flakeInputStale: Detector = {
    id: 'deps/flake-input-stale',
    watcher: 'deps',
    title: 'Flake inputs are recent',
    applies: (app) => app.stacks.includes('nix'),
    async run(app, ctx) {
        const config = await resolveDepsConfig(ctx, app)
        const files = await repoFiles(ctx, app)
        const lockfiles = filesNamed(files, 'flake.lock')
        const now = ctx.now()
        const findings: RawFinding[] = []
        for (const lockfile of lockfiles) {
            const text = await ctx.readFile(join(app.path, lockfile))
            if (text === null) continue
            let lock: FlakeLock
            try {
                lock = JSON.parse(text) as FlakeLock
            } catch (error) {
                throw new Error(
                    `${lockfile} is not valid JSON: ${(error as Error).message}`,
                    { cause: error },
                )
            }
            const nodes = lock.nodes ?? {}
            const root = lock.root ?? 'root'
            const direct = (nodes[root]?.inputs ?? {}) as Inputs
            const lockDir = dirOf(lockfile)
            const stale = (key: string | null) => {
                const locked = key ? nodes[key]?.locked : undefined
                if (!locked || locked.lastModified === undefined) return null
                const modified = new Date(locked.lastModified * 1000)
                const days = ageInDays(modified.toISOString(), now)
                return days > config.flakeMaxAgeDays ?
                        { locked, modified, days }
                    :   null
            }
            const alsoOld = new Map<string, Record<string, Json>[]>()
            for (const [key, input] of broughtBy(nodes, root, direct)) {
                const old = stale(key)
                if (!old) continue
                alsoOld.set(input, [
                    ...(alsoOld.get(input) ?? []),
                    {
                        node: key,
                        rev: old.locked.rev ?? null,
                        lastModified: old.modified.toISOString(),
                        ageDays: old.days,
                        url: inputUrl(old.locked),
                    },
                ])
            }
            for (const input of Object.keys(direct).toSorted()) {
                if (!isFlakeInput(input)) continue
                const own = stale(targetOf(nodes, root, direct[input]))
                const behind = (alsoOld.get(input) ?? []).toSorted((a, b) =>
                    String(a.node).localeCompare(String(b.node)),
                )
                if (!own && behind.length === 0) continue
                const oldest = Math.max(
                    own?.days ?? 0,
                    ...behind.map((entry) => Number(entry.ageDays)),
                )
                const names = behind.map(
                    (entry) => `${entry.node} (${entry.ageDays} days)`,
                )
                const subject = lockDir === '' ? input : `${lockDir}:${input}`
                const alsoText =
                    behind.length > 0 ?
                        ` Also old, brought by ${input}: ${names.join(', ')}.`
                    :   ''
                findings.push({
                    kind: 'flake-input-stale',
                    subject,
                    severity: oldest > NINETY_DAYS ? 'medium' : 'low',
                    title:
                        own ?
                            `Flake input ${input} is ${own.days} days old`
                        :   `Flake input ${input} brings ${behind.length === 1 ? 'an input' : 'inputs'} more than ${config.flakeMaxAgeDays} days old`,
                    detail: `${
                        own ?
                            `${lockfile} pins ${input} to a revision from ${own.modified.toISOString().slice(0, 10)}; `
                        :   `${lockfile} pins ${input} to a recent revision; `
                    }run nix flake update ${input}.${alsoText}`,
                    evidence: {
                        lockfile,
                        input,
                        ...(own ?
                            {
                                rev: own.locked.rev ?? null,
                                lastModified: own.modified.toISOString(),
                                ageDays: own.days,
                                url: inputUrl(own.locked),
                            }
                        :   {}),
                        alsoOld: behind,
                    },
                    fix: 'deterministic',
                    recipe: flakeUpdateRecipe(lockDir, input),
                })
            }
        }
        return refreshingNixHash(ctx, app, files, findings)
    },
}
