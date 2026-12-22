import { join } from 'node:path'
import type { Ctx } from '../../core/ctx.ts'
import { safeGit } from '../../core/git.ts'
import type { Detector } from '../../core/detector.ts'
import type { App } from '../../core/registry.ts'
import { isTestPath } from '../security/secret-rules.ts'
import { repoFiles } from './files.ts'
import {
    DEPS_HASH,
    NIX_HASH_STEP,
    nixHashFiles,
    nixHashScript,
    withHashScript,
} from './nix-hash.ts'
import { titles } from '../titles.ts'

const NODE_LOCKS =
    /(?:^|\/)(?:bun\.lockb?|package-lock\.json|pnpm-lock\.yaml|yarn\.lock)$/
const CARGO_LOCK = /(?:^|\/)Cargo\.lock$/
const GO_LOCK = /(?:^|\/)go\.sum$/

const LOCKS_OF: Record<string, RegExp[]> = {
    npmDepsHash: [NODE_LOCKS],
    pnpmDepsHash: [NODE_LOCKS],
    cargoHash: [CARGO_LOCK],
    cargoSha256: [CARGO_LOCK],
    vendorHash: [GO_LOCK],
    vendorSha256: [GO_LOCK],
    outputHash: [NODE_LOCKS, CARGO_LOCK, GO_LOCK],
}

async function lastCommit(
    ctx: Ctx,
    app: App,
    file: string,
): Promise<{ sha: string; at: string } | null> {
    const out = await safeGit(ctx, app.path, [
        'log',
        '-1',
        '--format=%H %cI',
        '--',
        file,
    ])
    const [sha, at] = out.stdout.trim().split(' ')
    return out.code === 0 && sha && at ? { sha, at } : null
}

async function changedInTree(
    ctx: Ctx,
    app: App,
    file: string,
): Promise<boolean> {
    const out = await safeGit(ctx, app.path, [
        'status',
        '--porcelain',
        '--ignore-submodules=all',
        '--',
        file,
    ])
    return out.code === 0 && out.stdout.trim() !== ''
}

async function isAncestor(
    ctx: Ctx,
    app: App,
    older: string,
    newer: string,
): Promise<boolean> {
    const out = await safeGit(ctx, app.path, [
        'merge-base',
        '--is-ancestor',
        older,
        newer,
    ])
    return out.code === 0
}

export const nixHashStale: Detector = {
    id: 'deps/nix-hash-stale',
    watcher: 'deps',
    title: 'Nix dependency hashes follow their lockfile',
    applies: (app) => app.stacks.includes('nix'),
    async run(app, ctx) {
        const files = await repoFiles(ctx, app)
        const hashFiles = await nixHashFiles(ctx, app, files)
        const stale: {
            hashFile: string
            key: string
            lockfile: string
            lockfileChanged: string
            hashFileChanged: string
        }[] = []
        for (const hashFile of hashFiles) {
            const text = (await ctx.readFile(join(app.path, hashFile))) ?? ''
            const keys = [
                ...text.matchAll(new RegExp(DEPS_HASH.source, 'g')),
            ].map((match) => match[1] as string)
            const patterns = [
                ...new Set(keys.flatMap((key) => LOCKS_OF[key] ?? [])),
            ]
            const hashed = await lastCommit(ctx, app, hashFile)
            if (!hashed || (await changedInTree(ctx, app, hashFile))) continue
            const locks = files.filter(
                (file) =>
                    !isTestPath(file)
                    && patterns.some((pattern) => pattern.test(file)),
            )
            for (const lockfile of locks) {
                const locked = await lastCommit(ctx, app, lockfile)
                if (!locked || locked.sha === hashed.sha) continue
                if (!(await isAncestor(ctx, app, hashed.sha, locked.sha)))
                    continue
                stale.push({
                    hashFile,
                    key: keys[0] as string,
                    lockfile,
                    lockfileChanged: locked.at,
                    hashFileChanged: hashed.at,
                })
            }
        }
        if (stale.length === 0) return []
        const names = [...new Set(stale.map((entry) => entry.hashFile))]
        const script = await nixHashScript(ctx, app, files, names)
        const recipe = withHashScript(
            {
                commands: [[NIX_HASH_STEP, ...names]],
                network: true,
                allowedPaths: names,
            },
            script,
        )
        return [
            {
                kind: 'nix-hash-stale',
                subject: names.join(','),
                severity: app.tier === 'prod' ? 'medium' : 'low',
                title: titles.buildWouldFail(),
                detail: `${stale.map((entry) => `${entry.lockfile} changed ${entry.lockfileChanged.slice(0, 10)}, after ${entry.hashFile} was last set (${entry.hashFileChanged.slice(0, 10)})`).join('; ')}. nix build will stop on a hash mismatch until the hash is refreshed.`,
                evidence: { stale },
                fix: 'deterministic',
                recipe,
            },
        ]
    },
}
