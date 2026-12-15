import {
    satisfiesCargo,
    satisfiesNpm,
    satisfiesPython,
} from '../deps/version.ts'

export type Group = 'runtime' | 'dev'
export type Manager = 'bun' | 'npm' | 'pnpm' | 'cargo' | 'go' | 'uv' | 'pip'

type Edge = { name: string; range: string | null; to: string | null }
type Node = { name: string; version: string; edges: Edge[] }
type Root = { id: string; name: string; group: Group; spec: string | null }

export type Graph = {
    manager: Manager
    nodes: Map<string, Node>
    roots: Root[]
    covers: 'full' | 'direct-only'
}

export type Reach = {
    known: boolean
    direct: boolean
    runtime: boolean
    via: string | null
    path: string[]
    spec: string | null
    ranges: (string | null)[]
}

type Table = Record<string, unknown>
const isTable = (value: unknown): value is Table =>
    typeof value === 'object' && value !== null && !Array.isArray(value)
const asTable = (value: unknown): Table => (isTable(value) ? value : {})
const strings = (value: unknown): Record<string, string> =>
    Object.fromEntries(
        Object.entries(asTable(value)).filter(
            (entry): entry is [string, string] => typeof entry[1] === 'string',
        ),
    )

function splitKey(key: string): string[] {
    const parts = key.split('/')
    const out: string[] = []
    for (let i = 0; i < parts.length; i++) {
        const part = parts[i] as string
        if (part.startsWith('@') && i + 1 < parts.length)
            out.push(`${part}/${parts[++i]}`)
        else out.push(part)
    }
    return out
}

function nameAt(ident: string): { name: string; version: string } | null {
    const at = ident.lastIndexOf('@')
    if (at <= 0) return null
    const version = ident.slice(at + 1)
    return /^\d/.test(version) ? { name: ident.slice(0, at), version } : null
}

const RUNTIME_SECTIONS = ['dependencies', 'optionalDependencies']

function npmRoots(
    workspace: Table,
    resolve: (name: string) => string | null,
    out: Root[],
): void {
    const sections: [string, Group][] = [
        ['dependencies', 'runtime'],
        ['optionalDependencies', 'runtime'],
        ['devDependencies', 'dev'],
    ]
    for (const [section, group] of sections)
        for (const [name, spec] of Object.entries(
            strings(workspace[section]),
        )) {
            const id = resolve(name)
            if (id) out.push({ id, name, group, spec })
        }
}

export function parseBun(text: string): Graph | null {
    const lock = Bun.JSONC.parse(text) as Table
    const packages = asTable(lock.packages)
    const nodes = new Map<string, Node>()
    for (const [key, value] of Object.entries(packages)) {
        const ident = Array.isArray(value) ? value[0] : null
        const parsed = typeof ident === 'string' ? nameAt(ident) : null
        if (!parsed) continue
        nodes.set(key, { ...parsed, edges: [] })
    }
    const resolve = (from: string, name: string): string | null => {
        const parts = splitKey(from)
        for (let i = parts.length; i >= 0; i--) {
            const candidate = [...parts.slice(0, i), name].join('/')
            if (nodes.has(candidate)) return candidate
        }
        return null
    }
    for (const [key, node] of nodes) {
        const meta = asTable((packages[key] as unknown[])[2])
        for (const section of [...RUNTIME_SECTIONS, 'peerDependencies'])
            for (const [name, range] of Object.entries(strings(meta[section])))
                node.edges.push({ name, range, to: resolve(key, name) })
    }
    const roots: Root[] = []
    for (const workspace of Object.values(asTable(lock.workspaces)))
        npmRoots(asTable(workspace), (name) => resolve('', name), roots)
    return { manager: 'bun', nodes, roots, covers: 'full' }
}

export function parseNpmLock(text: string): Graph | null {
    const lock = JSON.parse(text) as Table
    const packages = asTable(lock.packages)
    const nodes = new Map<string, Node>()
    for (const [key, value] of Object.entries(packages)) {
        const entry = asTable(value)
        if (!key.includes('node_modules/') || typeof entry.version !== 'string')
            continue
        const name = key.slice(key.lastIndexOf('node_modules/') + 13)
        nodes.set(key, { name, version: entry.version, edges: [] })
    }
    const resolve = (from: string, name: string): string | null => {
        let base = from
        for (;;) {
            const candidate = `${base ? `${base}/` : ''}node_modules/${name}`
            if (nodes.has(candidate)) return candidate
            const cut = base.lastIndexOf('/node_modules/')
            if (cut >= 0) base = base.slice(0, cut)
            else if (base.startsWith('node_modules/')) base = ''
            else if (base !== '') base = ''
            else return null
        }
    }
    for (const [key, node] of nodes) {
        const entry = asTable(packages[key])
        for (const section of [...RUNTIME_SECTIONS, 'peerDependencies'])
            for (const [name, range] of Object.entries(strings(entry[section])))
                node.edges.push({ name, range, to: resolve(key, name) })
    }
    const roots: Root[] = []
    for (const [key, value] of Object.entries(packages))
        if (!key.includes('node_modules/') && isTable(value) && !value.link)
            npmRoots(value, (name) => resolve(key, name), roots)
    return { manager: 'npm', nodes, roots, covers: 'full' }
}

const idOf = (name: string, version: string) => `${name}@${version}`

export function parsePnpmLock(text: string): Graph | null {
    const lock = asTable(Bun.YAML.parse(text))
    const snapshots = asTable(lock.snapshots ?? lock.packages)
    const nodes = new Map<string, Node>()
    for (const key of Object.keys(snapshots)) {
        const parsed = nameAt(key.replace(/\(.*$/, '').replace(/^\//, ''))
        if (parsed) nodes.set(key, { ...parsed, edges: [] })
    }
    const lookup = (name: string, version: string): string | null =>
        nodes.has(idOf(name, version)) ? idOf(name, version) : null
    for (const [key, node] of nodes) {
        const entry = asTable(snapshots[key])
        for (const section of ['dependencies', 'optionalDependencies'])
            for (const [name, version] of Object.entries(
                strings(entry[section]),
            ))
                node.edges.push({
                    name,
                    range: null,
                    to: lookup(name, version),
                })
    }
    const roots: Root[] = []
    const importers = isTable(lock.importers) ? lock.importers : { '.': lock }
    for (const importer of Object.values(importers)) {
        const table = asTable(importer)
        const sections: [string, Group][] = [
            ['dependencies', 'runtime'],
            ['optionalDependencies', 'runtime'],
            ['devDependencies', 'dev'],
        ]
        for (const [section, group] of sections)
            for (const [name, entry] of Object.entries(
                asTable(table[section]),
            )) {
                const version =
                    isTable(entry) ? entry.version
                    : typeof entry === 'string' ? entry
                    : null
                const spec =
                    isTable(entry) && typeof entry.specifier === 'string' ?
                        entry.specifier
                    :   null
                if (typeof version !== 'string') continue
                const id = lookup(name, version)
                if (id) roots.push({ id, name, group, spec })
            }
    }
    return { manager: 'pnpm', nodes, roots, covers: 'full' }
}

export type CargoManifests = { runtime: Set<string>; dev: Set<string> }

export function cargoManifests(texts: string[]): CargoManifests {
    const out: CargoManifests = { runtime: new Set(), dev: new Set() }
    for (const text of texts) {
        let manifest: Table
        try {
            manifest = Bun.TOML.parse(text) as Table
        } catch {
            continue
        }
        const tables = [manifest, ...Object.values(asTable(manifest.target))]
        for (const table of tables.map(asTable)) {
            for (const name of Object.keys(asTable(table.dependencies)))
                out.runtime.add(name)
            for (const name of Object.keys(
                asTable(table['build-dependencies']),
            ))
                out.runtime.add(name)
            for (const name of Object.keys(asTable(table['dev-dependencies'])))
                out.dev.add(name)
        }
        for (const name of Object.keys(
            asTable(asTable(manifest.workspace).dependencies),
        ))
            out.runtime.add(name)
    }
    return out
}

export function parseCargoLock(
    text: string,
    manifests: CargoManifests,
): Graph | null {
    const lock = Bun.TOML.parse(text) as Table
    const list = (Array.isArray(lock.package) ? lock.package : []).filter(
        isTable,
    )
    const nodes = new Map<string, Node>()
    const byName = new Map<string, string[]>()
    const members: string[] = []
    for (const pkg of list) {
        if (typeof pkg.name !== 'string' || typeof pkg.version !== 'string')
            continue
        const id = `${pkg.name}@${pkg.version}`
        nodes.set(id, { name: pkg.name, version: pkg.version, edges: [] })
        byName.set(pkg.name, [...(byName.get(pkg.name) ?? []), id])
        if (pkg.source === undefined) members.push(id)
    }
    const target = (dep: string): { name: string; to: string | null } => {
        const [name = '', version] = dep.split(' ')
        const ids = byName.get(name) ?? []
        const to =
            version ?
                (ids.find((id) => id === `${name}@${version}`) ?? null)
            :   (ids[0] ?? null)
        return { name, to }
    }
    for (const pkg of list) {
        const node = nodes.get(`${String(pkg.name)}@${String(pkg.version)}`)
        if (!node) continue
        for (const dep of Array.isArray(pkg.dependencies) ?
            pkg.dependencies
        :   [])
            if (typeof dep === 'string')
                node.edges.push({ ...target(dep), range: null })
    }
    const roots: Root[] = []
    for (const id of members)
        for (const edge of nodes.get(id)?.edges ?? [])
            if (edge.to && !members.includes(edge.to))
                roots.push({
                    id: edge.to,
                    name: edge.name,
                    group:
                        (
                            manifests.dev.has(edge.name)
                            && !manifests.runtime.has(edge.name)
                        ) ?
                            'dev'
                        :   'runtime',
                    spec: null,
                })
    return { manager: 'cargo', nodes, roots, covers: 'full' }
}

export function parseGoMod(text: string): Graph | null {
    const nodes = new Map<string, Node>()
    const roots: Root[] = []
    const tools = new Set<string>()
    let block: string | null = null
    for (const raw of text.split('\n')) {
        const line = raw.trim()
        if (line === ')') {
            block = null
            continue
        }
        const open = /^(require|tool)\s*\($/.exec(line)
        if (open) {
            block = open[1] as string
            continue
        }
        const single = /^(require|tool)\s+(\S.*)$/.exec(line)
        const kind = block ?? single?.[1]
        const body = block ? line : single?.[2]
        if (!kind || !body) continue
        if (kind === 'tool') {
            tools.add(body.split(/\s+/)[0] as string)
            continue
        }
        const [name, version] = body
            .replace(/\/\/.*$/, '')
            .trim()
            .split(/\s+/)
        if (!name || !version) continue
        nodes.set(name, {
            name,
            version: version.replace(/^v/, ''),
            edges: [],
        })
        if (!/\/\/\s*indirect/.test(body))
            roots.push({ id: name, name, group: 'runtime', spec: version })
    }
    for (const root of roots) if (tools.has(root.name)) root.group = 'dev'
    return { manager: 'go', nodes, roots, covers: 'direct-only' }
}

const pep503 = (name: string): string =>
    name.toLowerCase().replaceAll(/[-_.]+/g, '-')

export function parseUvLock(text: string): Graph | null {
    const lock = Bun.TOML.parse(text) as Table
    const list = (Array.isArray(lock.package) ? lock.package : []).filter(
        isTable,
    )
    const nodes = new Map<string, Node>()
    const uvId = (name: string) => pep503(name)
    for (const pkg of list)
        if (typeof pkg.name === 'string' && typeof pkg.version === 'string')
            nodes.set(uvId(pkg.name), {
                name: pkg.name,
                version: pkg.version,
                edges: [],
            })
    const refs = (value: unknown): string[] =>
        (Array.isArray(value) ? value : [])
            .filter(isTable)
            .map((dep) => String(dep.name))
    for (const pkg of list) {
        const node = nodes.get(uvId(String(pkg.name)))
        if (!node) continue
        for (const name of refs(pkg.dependencies))
            node.edges.push({
                name,
                range: null,
                to: nodes.has(uvId(name)) ? uvId(name) : null,
            })
    }
    const roots: Root[] = []
    for (const pkg of list) {
        const source = asTable(pkg.source)
        if (!source.virtual && !source.editable) continue
        const specs = new Map<string, string>()
        for (const dep of (
            Array.isArray(asTable(pkg.metadata)['requires-dist'])
        ) ?
            (asTable(pkg.metadata)['requires-dist'] as unknown[])
        :   [])
            if (isTable(dep) && typeof dep.specifier === 'string')
                specs.set(uvId(String(dep.name)), dep.specifier)
        const add = (names: string[], group: Group): void => {
            for (const name of names)
                if (nodes.has(uvId(name)))
                    roots.push({
                        id: uvId(name),
                        name,
                        group,
                        spec: specs.get(uvId(name)) ?? null,
                    })
        }
        add(refs(pkg.dependencies), 'runtime')
        for (const group of Object.values(
            asTable(pkg['optional-dependencies']),
        ))
            add(refs(group), 'runtime')
        for (const group of Object.values(asTable(pkg['dev-dependencies'])))
            add(refs(group), 'dev')
    }
    return { manager: 'uv', nodes, roots, covers: 'full' }
}

export function parseRequirements(text: string): Graph | null {
    const nodes = new Map<string, Node>()
    const roots: Root[] = []
    for (const raw of text.split('\n')) {
        const match = /^([A-Za-z0-9_.-]+)\s*==\s*([^\s;#]+)/.exec(raw.trim())
        if (!match) continue
        const [, name, version] = match as unknown as [string, string, string]
        const id = pep503(name)
        nodes.set(id, { name, version, edges: [] })
        roots.push({ id, name, group: 'runtime', spec: `==${version}` })
    }
    return { manager: 'pip', nodes, roots, covers: 'direct-only' }
}

const UNKNOWN: Reach = {
    known: false,
    direct: false,
    runtime: true,
    via: null,
    path: [],
    spec: null,
    ranges: [],
}

function walk(graph: Graph, group: Group): Map<string, string[]> {
    const paths = new Map<string, string[]>()
    const queue: string[] = []
    for (const root of graph.roots) {
        const node = graph.nodes.get(root.id)
        if (root.group !== group || !node || paths.has(root.id)) continue
        paths.set(root.id, [node.name])
        queue.push(root.id)
    }
    for (let i = 0; i < queue.length; i++) {
        const id = queue[i] as string
        for (const edge of (graph.nodes.get(id) as Node).edges) {
            const child = edge.to ? graph.nodes.get(edge.to) : undefined
            if (!edge.to || !child || paths.has(edge.to)) continue
            paths.set(edge.to, [...(paths.get(id) as string[]), child.name])
            queue.push(edge.to)
        }
    }
    return paths
}

export function reachability(
    graph: Graph | null,
): (name: string, version: string) => Reach {
    if (!graph) return () => UNKNOWN
    const runtime = walk(graph, 'runtime')
    const dev = walk(graph, 'dev')
    const incoming = new Map<string, (string | null)[]>()
    for (const node of graph.nodes.values())
        for (const edge of node.edges)
            if (edge.to)
                incoming.set(edge.to, [
                    ...(incoming.get(edge.to) ?? []),
                    edge.range,
                ])
    const byVersion = new Map<string, Reach>()
    for (const [id, node] of graph.nodes) {
        const roots = graph.roots.filter((root) => root.id === id)
        const path = runtime.get(id) ?? dev.get(id) ?? []
        const reach: Reach = {
            known: graph.covers === 'full' || roots.length > 0,
            direct: roots.length > 0,
            runtime: graph.covers === 'full' ? runtime.has(id) : !dev.has(id),
            via: path[0] ?? null,
            path,
            spec: roots[0]?.spec ?? null,
            ranges: incoming.get(id) ?? [],
        }
        const key = `${node.name}@${node.version}`
        const old = byVersion.get(key)
        byVersion.set(
            key,
            old ?
                {
                    ...old,
                    direct: old.direct || reach.direct,
                    runtime: old.runtime || reach.runtime,
                    ranges: [...old.ranges, ...reach.ranges],
                    ...((
                        old.path.length > 0
                        && old.path.length <= reach.path.length
                    ) ?
                        {}
                    :   { path: reach.path, via: reach.via }),
                    spec: old.spec ?? reach.spec,
                }
            :   reach,
        )
    }
    return (name, version) => byVersion.get(`${name}@${version}`) ?? UNKNOWN
}

export function allows(
    manager: Manager,
    range: string | null,
    installed: string,
    fixed: string,
): boolean {
    if (range === null) return caretCompatible(installed, fixed)
    if (manager === 'cargo') return satisfiesCargo(fixed, range)
    if (manager === 'uv' || manager === 'pip')
        return satisfiesPython(fixed, range)
    return satisfiesNpm(fixed, range)
}

function caretCompatible(installed: string, fixed: string): boolean {
    const [a = 0, b = 0] = installed.match(/\d+/g)?.map(Number) ?? []
    const [x = 0, y = 0] = fixed.match(/\d+/g)?.map(Number) ?? []
    return a === 0 ? a === x && b === y : a === x
}
