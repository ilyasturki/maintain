import { join } from 'node:path'
import type { Detector } from '../../core/detector.ts'
import type { RawFinding } from '../../core/finding.ts'
import type { Recipe } from '../../core/recipe.ts'
import { declaredRequirements } from './ecosystems/python.ts'
import { dirOf, filesNamed, inRepo, nearestFile, repoFiles } from './files.ts'
import { manifestSpecs, NPM_LOCKFILES, readNpmLock } from './npm-lock.ts'
import { refreshingNixHash } from './nix-hash.ts'
import { packageTool } from './tool.ts'
import { titles } from '../titles.ts'

const LOCK_OF = {
    bun: 'bun.lock',
    npm: 'package-lock.json',
    pnpm: 'pnpm-lock.yaml',
}

const MANAGES = new Set(['bun', 'node', 'rust', 'python'])

type Table = Record<string, unknown>
const isTable = (value: unknown): value is Table =>
    typeof value === 'object' && value !== null && !Array.isArray(value)

export function npmInstallRecipe(
    pm: string,
    dir: string,
    lock: string,
): Recipe {
    const command =
        pm === 'npm' ? ['npm', 'install', '--package-lock-only']
        : pm === 'pnpm' ? ['pnpm', 'install', '--lockfile-only']
        : ['bun', 'install']
    return {
        commands: [command],
        network: true,
        allowedPaths: [lock, inRepo(dir, 'package.json')],
    }
}

export const lockfileMissing: Detector = {
    id: 'deps/lockfile-missing',
    watcher: 'deps',
    title: 'Manifests have a lockfile',
    applies: (app) => app.stacks.some((stack) => MANAGES.has(stack)),
    async run(app, ctx) {
        const files = await repoFiles(ctx, app)
        const set = new Set(files)
        const findings: RawFinding[] = []
        const report = (
            manifest: string,
            lockfile: string,
            recipe: Recipe,
        ): void => {
            findings.push({
                kind: 'lockfile-missing',
                subject: manifest,
                severity: 'medium',
                title: titles.noVersionRecord(),
                detail: `No ${lockfile} covers ${manifest}, so installs are not reproducible.`,
                evidence: { manifest, expected: lockfile },
                fix: 'deterministic',
                recipe,
            })
        }
        for (const path of filesNamed(files, 'package.json')) {
            const dir = dirOf(path)
            if (nearestFile(set, dir, NPM_LOCKFILES)) continue
            const json = JSON.parse(
                (await ctx.readFile(join(app.path, path))) ?? '{}',
            ) as Table
            if (Object.keys(manifestSpecs(json)).length === 0) continue
            const pm = await packageTool(
                ctx,
                app.path,
                dir,
                app.stacks.includes('bun') ? 'bun' : 'npm',
            )
            // No command writes yarn's lockfile alone, and another tool's would be wrong.
            if (pm === 'yarn') continue
            const lock = inRepo(dir, LOCK_OF[pm])
            report(path, lock, npmInstallRecipe(pm, dir, lock))
        }
        for (const path of filesNamed(files, 'pyproject.toml')) {
            const dir = dirOf(path)
            if (nearestFile(set, dir, ['uv.lock'])) continue
            const text = (await ctx.readFile(join(app.path, path))) ?? ''
            const pyproject = Bun.TOML.parse(text) as Table
            if (declaredRequirements(pyproject).length === 0) continue
            const lock = inRepo(dir, 'uv.lock')
            report(path, lock, {
                commands: [['uv', 'lock']],
                network: true,
                allowedPaths: [lock, path],
            })
        }
        for (const path of filesNamed(files, 'Cargo.toml')) {
            const dir = dirOf(path)
            if (nearestFile(set, dir, ['Cargo.lock'])) continue
            const text = (await ctx.readFile(join(app.path, path))) ?? ''
            const manifest = Bun.TOML.parse(text) as Table
            const isBinary =
                Array.isArray(manifest.bin)
                || set.has(inRepo(dir, 'src/main.rs'))
            if (!isTable(manifest.package) || !isBinary) continue
            const lock = inRepo(dir, 'Cargo.lock')
            report(path, lock, {
                commands: [['cargo', 'generate-lockfile']],
                network: true,
                allowedPaths: [lock],
            })
        }
        return refreshingNixHash(ctx, app, files, findings)
    },
}

export const lockfileDrift: Detector = {
    id: 'deps/lockfile-drift',
    watcher: 'deps',
    title: 'Lockfiles match their manifests',
    applies: (app) =>
        app.stacks.some((stack) => ['bun', 'node'].includes(stack)),
    async run(app, ctx) {
        const files = await repoFiles(ctx, app)
        const set = new Set(files)
        const findings: RawFinding[] = []
        for (const path of filesNamed(files, 'package.json')) {
            const lock = await readNpmLock(ctx, app, set, path)
            if (!lock?.parsed || lock.specs === null) continue
            const json = JSON.parse(
                (await ctx.readFile(join(app.path, path))) ?? '{}',
            ) as Table
            const specs = manifestSpecs(json)
            const missing = Object.keys(specs)
                .filter((name) => !(name in lock.specs!))
                .toSorted()
            const changed = Object.keys(specs)
                .filter(
                    (name) =>
                        name in lock.specs!
                        && lock.specs![name] !== specs[name],
                )
                .toSorted()
            if (missing.length === 0 && changed.length === 0) continue
            findings.push({
                kind: 'lockfile-drift',
                subject: path,
                severity: 'medium',
                title: titles.versionRecordOld(),
                detail: `${missing.length} dependencies are missing from ${lock.file} and ${changed.length} have a different range.`,
                evidence: {
                    manifest: path,
                    lockfile: lock.file,
                    missing,
                    changed,
                },
                fix: 'deterministic',
                recipe: npmInstallRecipe(lock.pm, dirOf(path), lock.file),
            })
        }
        return refreshingNixHash(ctx, app, files, findings)
    },
}
