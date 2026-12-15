import { join } from 'node:path'
import type { Detector } from '../../core/detector.ts'
import type { RawFinding } from '../../core/finding.ts'
import { resolveDepsConfig } from '../../core/policy.ts'
import type { Recipe } from '../../core/recipe.ts'
import { ageInDays } from './cooldown.ts'
import { dirOf, inRepo, filesNamed, repoFiles } from './files.ts'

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
        const lockfiles = filesNamed(await repoFiles(ctx, app), 'flake.lock')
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
            const direct = nodes[lock.root ?? 'root']?.inputs ?? {}
            const lockDir = dirOf(lockfile)
            for (const [input, target] of Object.entries(direct)) {
                const key = typeof target === 'string' ? target : null
                const locked = key ? nodes[key]?.locked : undefined
                if (!locked || locked.lastModified === undefined) continue
                const modified = new Date(locked.lastModified * 1000)
                const days = ageInDays(modified.toISOString(), now)
                if (days <= config.flakeMaxAgeDays) continue
                const subject = lockDir === '' ? input : `${lockDir}:${input}`
                findings.push({
                    kind: 'flake-input-stale',
                    subject,
                    severity: days > NINETY_DAYS ? 'medium' : 'low',
                    title: `Flake input ${input} is ${days} days old`,
                    detail: `${lockfile} pins ${input} to a revision from ${modified.toISOString().slice(0, 10)}; run nix flake update ${input}.`,
                    evidence: {
                        lockfile,
                        input,
                        rev: locked.rev ?? null,
                        lastModified: modified.toISOString(),
                        ageDays: days,
                        url: inputUrl(locked),
                    },
                    fix: 'deterministic',
                    recipe: flakeUpdateRecipe(lockDir, input),
                })
            }
        }
        return findings
    },
}
