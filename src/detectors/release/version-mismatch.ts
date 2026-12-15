import { join } from 'node:path'
import type { Ctx } from '../../core/ctx.ts'
import type { Detector } from '../../core/detector.ts'
import type { RawFinding } from '../../core/finding.ts'
import type { App } from '../../core/registry.ts'
import { resolveReleaseConfig } from '../../core/release-config.ts'
import type { Recipe } from '../../core/recipe.ts'
import { git } from './git.ts'
import { compareVersions, normalized, parseVersion } from './semver.ts'

type Source = {
    file: string
    label: string
    version: string
    rewrite(text: string, to: string): string
}

const escape = (text: string): string =>
    text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

function replaceFirst(text: string, pattern: RegExp, to: string): string {
    return text.replace(
        pattern,
        (_all, before: string, after: string) => `${before}${to}${after}`,
    )
}

function tomlVersion(
    text: string,
    sections: string[],
): { version: string; pattern: RegExp } | null {
    for (const section of sections) {
        const start = text.search(
            new RegExp(`^\\[${escape(section)}\\]\\s*$`, 'm'),
        )
        if (start < 0) continue
        const rest = text.slice(start).split('\n').slice(1)
        const end = rest.findIndex((line) => line.startsWith('['))
        const body = (end < 0 ? rest : rest.slice(0, end)).join('\n')
        const match = /^version\s*=\s*"([^"]+)"/m.exec(body)
        if (!match) continue
        return {
            version: match[1] as string,
            pattern: new RegExp(
                `(^\\[${escape(section)}\\]\\s*$[\\s\\S]*?^version\\s*=\\s*")${escape(match[1] as string)}(")`,
                'm',
            ),
        }
    }
    return null
}

async function read(ctx: Ctx, app: App, file: string): Promise<string | null> {
    return ctx.readFile(join(app.path, file))
}

const at = (path: string, name: string): string =>
    path === '.' ? name : `${path}/${name}`

async function sources(
    ctx: Ctx,
    app: App,
    path: string,
): Promise<{ found: Source[]; related: Record<string, string> }> {
    const found: Source[] = []
    const related: Record<string, string> = {}
    const add = (source: Source): void => {
        if (parseVersion(source.version)) found.push(source)
    }

    const packageFile = at(path, 'package.json')
    const packageText = await read(ctx, app, packageFile)
    if (packageText !== null) {
        let version: unknown
        try {
            version = (JSON.parse(packageText) as { version?: unknown }).version
        } catch {
            version = undefined
        }
        if (typeof version === 'string')
            add({
                file: packageFile,
                label: 'package.json',
                version,
                rewrite: (text, to) =>
                    replaceFirst(
                        text,
                        new RegExp(
                            `("version"\\s*:\\s*")${escape(version)}(")`,
                        ),
                        to,
                    ),
            })
        const lockFile = at(path, 'package-lock.json')
        const lock = await read(ctx, app, lockFile)
        if (lock !== null) related[lockFile] = lock
    }

    const versionFile = at(path, 'VERSION')
    const versionText = await read(ctx, app, versionFile)
    const versionLine = versionText?.split('\n')[0]?.trim()
    if (versionText !== null && versionLine)
        add({
            file: versionFile,
            label: 'VERSION',
            version: versionLine,
            rewrite: (text, to) => text.replace(versionLine, () => to),
        })

    const flakeFile = at(path, 'flake.nix')
    const flake = await read(ctx, app, flakeFile)
    if (flake !== null && !/fileContents\s+\.?\/?[^;\n]*VERSION/.test(flake)) {
        const matches = [
            ...flake.matchAll(/(?<![\w.-])version\s*=\s*"([^"]+)";/g),
        ]
        const distinct = new Set(matches.map((m) => m[1]))
        const only = matches[0]?.[1]
        if (distinct.size === 1 && only)
            add({
                file: flakeFile,
                label: 'flake.nix',
                version: only,
                rewrite: (text, to) =>
                    replaceFirst(
                        text,
                        new RegExp(
                            `((?<![\\w.-])version\\s*=\\s*")${escape(only)}(";)`,
                            'm',
                        ),
                        to,
                    ),
            })
    }

    const cargoFile = at(path, 'Cargo.toml')
    const cargo = await read(ctx, app, cargoFile)
    const crate = cargo === null ? null : tomlVersion(cargo, ['package'])
    if (crate) {
        add({
            file: cargoFile,
            label: 'Cargo.toml',
            version: crate.version,
            rewrite: (text, to) => replaceFirst(text, crate.pattern, to),
        })
        const lockFile = at(path, 'Cargo.lock')
        const lock = await read(ctx, app, lockFile)
        if (lock !== null) related[lockFile] = lock
    }

    const pyFile = at(path, 'pyproject.toml')
    const py = await read(ctx, app, pyFile)
    const project =
        py === null ? null : tomlVersion(py, ['project', 'tool.poetry'])
    if (project)
        add({
            file: pyFile,
            label: 'pyproject.toml',
            version: project.version,
            rewrite: (text, to) => replaceFirst(text, project.pattern, to),
        })

    const listing = await git(ctx, app, [
        'ls-files',
        '--',
        at(path, '*build.gradle'),
        at(path, '*build.gradle.kts'),
    ])
    for (const file of listing.out.split('\n').filter(Boolean)) {
        const text = await read(ctx, app, file)
        const name =
            text === null ? null : (
                /versionName\s*=?\s*"([^"]+)"/.exec(text)?.[1]
            )
        if (name)
            add({
                file,
                label: 'the Android versionName',
                version: name,
                rewrite: (body, to) =>
                    replaceFirst(
                        body,
                        new RegExp(
                            `(versionName\\s*=?\\s*")${escape(name)}(")`,
                        ),
                        to,
                    ),
            })
    }
    return { found, related }
}

function lockRewrite(
    file: string,
    text: string,
    from: string,
    to: string,
): string {
    if (file.endsWith('package-lock.json')) {
        const top = new RegExp(
            `^(\\{[\\s\\S]*?"version"\\s*:\\s*")${escape(from)}(")`,
        )
        const inner = new RegExp(
            `("packages"\\s*:\\s*\\{\\s*""\\s*:\\s*\\{[^}]*?"version"\\s*:\\s*")${escape(from)}(")`,
        )
        return replaceFirst(replaceFirst(text, top, to), inner, to)
    }
    return text.replace(
        new RegExp(`(\\nname = "[^"]+"\\nversion = ")${escape(from)}(")`),
        (_all, before: string, after: string) => `${before}${to}${after}`,
    )
}

export const releaseVersionMismatch: Detector = {
    id: 'release/version-mismatch',
    watcher: 'release',
    title: 'Every file that states the version agrees',
    applies: () => true,
    async run(app, ctx) {
        const { paths } = await resolveReleaseConfig(ctx, app)
        const findings: RawFinding[] = []
        for (const path of paths) {
            const { found, related } = await sources(ctx, app, path)
            const parsed = found.map((source) => ({
                source,
                version: parseVersion(source.version)!,
            }))
            if (new Set(parsed.map((p) => normalized(p.version))).size < 2)
                continue
            const highest = parsed.toSorted((a, b) =>
                compareVersions(b.version, a.version),
            )[0]!
            const target = highest.source.version
            const behind = parsed.filter(
                (p) => compareVersions(p.version, highest.version) !== 0,
            )
            const writes: { path: string; content: string }[] = []
            for (const { source } of behind) {
                const text = await read(ctx, app, source.file)
                if (text === null) continue
                writes.push({
                    path: source.file,
                    content: source.rewrite(text, target),
                })
                const lock = Object.keys(related).find(
                    (file) =>
                        file.slice(0, file.lastIndexOf('/') + 1)
                            === source.file.slice(
                                0,
                                source.file.lastIndexOf('/') + 1,
                            )
                        && (file.endsWith('package-lock.json') ?
                            source.label === 'package.json'
                        :   source.label === 'Cargo.toml'),
                )
                if (lock)
                    writes.push({
                        path: lock,
                        content: lockRewrite(
                            lock,
                            related[lock] as string,
                            source.version,
                            target,
                        ),
                    })
            }
            const changed = writes.filter(
                (write) =>
                    !(write.path in related)
                    || write.content !== related[write.path],
            )
            const recipe: Recipe = {
                writes: changed,
                commands: [],
                allowedPaths: changed.map((write) => write.path),
            }
            const where = path === '.' ? '' : ` in ${path}`
            findings.push({
                kind: 'version-mismatch',
                subject: path,
                severity: 'low',
                title: `The version differs between files${where}`,
                detail: `${parsed
                    .map((p) => `${p.source.label} says ${p.source.version}`)
                    .join(', ')}. Aligning them on ${target}, the highest.`,
                evidence: {
                    path,
                    target,
                    files: parsed.map((p) => ({
                        file: p.source.file,
                        version: p.source.version,
                    })),
                },
                fix: 'deterministic',
                recipe,
            })
        }
        return findings
    },
}
