import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import type { Ctx } from '../src/core/ctx.ts'
import type { Detector } from '../src/core/detector.ts'
import { compare } from '../src/detectors/ci/bot-pr-versions.ts'
import { type World, ok } from './fixkit.ts'

type Versions = Record<string, string>
type Kind = {
    files: string[]
    program: string
    render(versions: Versions): Record<string, string>
    read(files: Record<string, string>): Versions
    update(name: string, from: string, to: string): string[]
}

const json = (value: unknown): string => `${JSON.stringify(value, null, 2)}\n`
const names = (versions: Versions): string[] => Object.keys(versions).toSorted()
const dependencies = (versions: Versions, range = '^') =>
    Object.fromEntries(
        names(versions).map((name) => [name, `${range}${versions[name]}`]),
    )
const manifest = (versions: Versions): string =>
    json({
        name: 'app',
        scripts: { start: 'bun server.js' },
        dependencies: dependencies(versions),
    })
const readManifest = (text: string): Versions =>
    Object.fromEntries(
        Object.entries(
            (JSON.parse(text) as { dependencies: Versions }).dependencies,
        ).map(([name, range]) => [name, range.replace('^', '')]),
    )
const blocks = (versions: Versions): string =>
    names(versions)
        .map(
            (name) =>
                `[[package]]\nname = "${name}"\nversion = "${versions[name]}"\n`,
        )
        .join('')
const readBlocks = (text: string): Versions =>
    Object.fromEntries(
        [...text.matchAll(/name = "(.+)"\nversion = "(.+)"/g)].map(
            ([, name, version]) => [name as string, version as string],
        ),
    )

export const KINDS = {
    npm: {
        files: ['package.json', 'package-lock.json'],
        program: 'npm',
        render: (versions) => ({
            'package.json': manifest(versions),
            'package-lock.json': json({
                packages: Object.fromEntries(
                    names(versions).map((name) => [
                        `node_modules/${name}`,
                        { version: versions[name] },
                    ]),
                ),
            }),
        }),
        read: (files) => readManifest(files['package.json'] as string),
        update: (name, _, to) => ['npm', 'install', `${name}@${to}`],
    },
    bun: {
        files: ['package.json', 'bun.lock'],
        program: 'bun',
        render: (versions) => ({
            'package.json': manifest(versions),
            'bun.lock': json({
                packages: Object.fromEntries(
                    names(versions).map((name) => [
                        name,
                        [`${name}@${versions[name]}`],
                    ]),
                ),
            }),
        }),
        read: (files) => readManifest(files['package.json'] as string),
        update: (name, _, to) => ['bun', 'add', `${name}@${to}`],
    },
    'no lock file': {
        files: ['package.json'],
        program: 'npm',
        render: (versions) => ({ 'package.json': manifest(versions) }),
        read: (files) => readManifest(files['package.json'] as string),
        update: (name, _, to) => ['npm', 'install', `${name}@${to}`],
    },
    python: {
        files: ['uv.lock'],
        program: 'uv',
        render: (versions) => ({ 'uv.lock': blocks(versions) }),
        read: (files) => readBlocks(files['uv.lock'] as string),
        update: (name, _, to) => [
            'uv',
            'lock',
            '--upgrade-package',
            `${name}==${to}`,
        ],
    },
    'python past its range': {
        files: ['uv.lock', 'pyproject.toml'],
        program: 'uv',
        render: (versions) => ({
            'uv.lock': blocks(versions),
            'pyproject.toml': `[project]\nname = "app"\ndependencies = [\n${names(
                versions,
            )
                .map((name) => `    "${name}>=${versions[name]}",\n`)
                .join('')}]\n`,
        }),
        read: (files) => readBlocks(files['uv.lock'] as string),
        update: (name, _, to) => ['uv', 'add', `${name}>=${to}`],
    },
    rust: {
        files: ['Cargo.lock'],
        program: 'cargo',
        render: (versions) => ({ 'Cargo.lock': blocks(versions) }),
        read: (files) => readBlocks(files['Cargo.lock'] as string),
        update: (name, from, to) => [
            'cargo',
            'update',
            '--package',
            `${name}@${from}`,
            '--precise',
            to,
        ],
    },
    go: {
        files: ['go.mod'],
        program: 'go',
        render: (versions) => ({
            'go.mod': `module example.com/app\n\ngo 1.24\n\nrequire (\n${names(
                versions,
            )
                .map((name) => `\texample.com/${name} v${versions[name]}\n`)
                .join('')})\n`,
        }),
        read: (files) =>
            Object.fromEntries(
                [
                    ...(files['go.mod'] as string).matchAll(
                        /\texample\.com\/(\S+) v(\S+)/g,
                    ),
                ].map(([, name, version]) => [
                    name as string,
                    version as string,
                ]),
            ),
        update: (name, _, to) => ['go', 'get', `example.com/${name}@v${to}`],
    },
} satisfies Record<string, Kind>

export type KindName = keyof typeof KINDS

const readAt = (kind: Kind, dir: string): Versions =>
    kind.read(
        Object.fromEntries(
            kind.files.map((file) => [
                file,
                readFileSync(join(dir, file), 'utf8'),
            ]),
        ),
    )

const majorOf = (version: string): string => version.split('.')[0] as string

const asked = (kind: Kind, args: readonly string[]): [string, string][] => {
    if (kind.program === 'cargo') {
        const at = args.indexOf('--package')
        const name = (args[at + 1] ?? '').split('@')[0] as string
        return at < 0 ? [] : [[name, args[args.indexOf('--precise') + 1] ?? '']]
    }
    return args.flatMap((word): [string, string][] => {
        const [, name, to] =
            /^(?:example\.com\/)?([\w-]+)(?:@v?|==|>=)(\d[\w.]*)$/.exec(word)
            ?? []
        return name && to ? [[name, to]] : []
    })
}

export type Registry = {
    // The newest version of each package, as the place they come from says it now.
    latest: Versions
    // What installing a package also moves.
    brings: Record<string, Versions>
    // Packages whose update stops with an error.
    broken: Set<string>
    ran: string[]
    writes: Record<string, string>
    // What happens elsewhere while an update is made.
    during(name: string): void
}

// One update for each package behind its newest version.
export function outdatedPackages(kind: Kind, registry: Registry): Detector {
    const full = (name: string): string =>
        kind.program === 'go' ? `example.com/${name}` : name
    return {
        id: 'deps/outdated',
        watcher: 'deps',
        title: 'Packages are recent',
        applies: () => true,
        run(app) {
            const now = readAt(kind, app.path)
            return Promise.resolve(
                names(now).flatMap((name) => {
                    const from = now[name] as string
                    const to = registry.latest[name]
                    if (!to || compare(to, from) <= 0) return []
                    const cls =
                        majorOf(to) === majorOf(from) ? 'minor' : 'major'
                    return [
                        {
                            kind: 'outdated' as const,
                            subject: name,
                            severity: 'low' as const,
                            title: `New version of ${name}`,
                            detail: `${name} has a newer version.`,
                            evidence: {
                                class: cls,
                                packages: [
                                    {
                                        name: full(name),
                                        current: from,
                                        target: to,
                                        coveredBy: null,
                                    },
                                ],
                            },
                            fix: 'deterministic' as const,
                            recipe: {
                                commands: [kind.update(name, from, to)],
                                network: true,
                                allowedPaths: [
                                    ...kind.files,
                                    ...Object.keys(registry.writes),
                                ],
                            },
                        },
                    ]
                }),
            )
        },
    }
}

export const registryOf = (latest: Versions): Registry => ({
    latest,
    brings: {},
    broken: new Set(),
    ran: [],
    writes: {},
    during() {},
})

export const filesOf = (kind: Kind, versions: Versions) => kind.render(versions)

// Stands for the package managers, which would ask the network.
export function installPrograms(
    w: World,
    kind: Kind,
    registry: Registry,
): void {
    const programs = new Set(['npm', 'bun', 'uv', 'cargo', 'go', 'python3'])
    const real = w.env.ctx
    const ctx: Ctx = {
        ...real,
        exec(outer, given, options) {
            const at = given.findLastIndex(
                (word, i) =>
                    programs.has(basename(word))
                    && (['install', 'ci'].includes(given[i + 1] ?? '')
                        || asked(kind, given.slice(i + 1)).length > 0),
            )
            const inside = outer !== 'git' && at >= 0
            const cmd = inside ? basename(given[at] as string) : outer
            const args = inside ? given.slice(at + 1) : given
            if (!programs.has(cmd)) return real.exec(outer, given, options)
            // The sandbox is told the folder of the app among its own words.
            const cwd = (
                inside ?
                    given
                        .slice(0, at)
                        .findLast((word) =>
                            existsSync(join(word, kind.files[0] as string)),
                        )
                :   options?.cwd) as string
            const wanted = asked(kind, args)
            if (wanted.length === 0) return Promise.resolve(ok())
            registry.ran.push([cmd, ...args].join(' '))
            const stops = wanted.find(([name]) => registry.broken.has(name))
            if (stops)
                return Promise.resolve({
                    ...ok(),
                    code: 1,
                    stderr: `no such version of ${stops[0]}`,
                })
            for (const [name] of wanted) registry.during(name)
            const now = readAt(kind, cwd)
            for (const [name, to] of wanted)
                Object.assign(now, { [name]: to }, registry.brings[name])
            for (const [file, text] of Object.entries({
                ...kind.render(now),
                ...registry.writes,
            })) {
                mkdirSync(join(cwd, file, '..'), { recursive: true })
                writeFileSync(join(cwd, file), text)
            }
            return Promise.resolve(ok())
        },
    }
    w.ctx = ctx
    w.env.ctx = ctx
}
