import { createHash } from 'node:crypto'
import type { Ctx } from '../core/ctx.ts'
import type { Db } from '../core/db.ts'
import { escapeTags } from '../agent/untrusted.ts'
import { isSecretFile, redact } from '../core/secrets.ts'
import { isTestFile } from '../fix/proof.ts'
import { gitAt } from './grounding.ts'

const MAX_TREE = 400
const MAX_ROUTES = 60
const MANIFESTS = [
    'package.json',
    'go.mod',
    'Cargo.toml',
    'pyproject.toml',
    'flake.nix',
    'deno.json',
    'Makefile',
]
const READMES = ['README.md', 'README', 'readme.md', 'README.rst']
const IGNORED = /(^|\/)(node_modules|dist|build|vendor|target|\.git)\//
const ROUTE_PATTERN = [
    String.raw`\.(get|post|put|patch|delete|all)\(\s*['"\`]/`,
    String.raw`@(app|router|bp|blueprint)\.(route|get|post|put|delete|patch)\(`,
    String.raw`HandleFunc\(|\.Handle\(`,
    String.raw`\.(Get|Post|Put|Delete|Patch)\(\s*"/`,
    String.raw`pathname\s*[=!]==?\s*['"\`]/|case\s+['"\`]/`,
    String.raw`\.command\(\s*['"]`,
    String.raw`add_parser\(`,
    String.raw`Use:\s+"`,
].join('|')

export type Dossier = { text: string; hash: string }

type Entry = { path: string; size: number }

async function tree(
    git: ReturnType<typeof gitAt>,
    ref: string,
): Promise<Entry[]> {
    const out = await git(['ls-tree', '-r', '-l', ref])
    return out.stdout
        .split('\n')
        .map((line) => /^\d+ blob [0-9a-f]+\s+(\d+)\t(.+)$/.exec(line))
        .flatMap((m) =>
            m && !IGNORED.test(m[2] as string) ?
                [{ path: m[2] as string, size: Number(m[1]) }]
            :   [],
        )
}

async function show(
    git: ReturnType<typeof gitAt>,
    ref: string,
    path: string,
    limit: number,
): Promise<string | null> {
    if (isSecretFile(path)) return null
    const out = await git(['show', `${ref}:${path}`])
    if (out.code !== 0 || out.stdout.includes('\0')) return null
    return out.stdout.length > limit ?
            `${out.stdout.slice(0, limit)}\n[cut at ${limit} characters]`
        :   out.stdout
}

function treeSection(entries: Entry[]): string {
    const shown = entries.slice(0, MAX_TREE)
    const lines = shown.map(
        (e) =>
            `${e.path}  ${e.size}${isSecretFile(e.path) ? '  (secret-looking name, content never shown)' : ''}`,
    )
    if (entries.length > shown.length)
        lines.push(`... and ${entries.length - shown.length} more files`)
    return lines.join('\n')
}

function testLayout(entries: Entry[]): string {
    const dirs = new Map<string, number>()
    for (const { path } of entries) {
        if (!isTestFile(path)) continue
        const dir =
            path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '.'
        dirs.set(dir, (dirs.get(dir) ?? 0) + 1)
    }
    if (dirs.size === 0) return 'no test files found'
    return [...dirs.entries()]
        .toSorted((a, b) => a[0].localeCompare(b[0]))
        .slice(0, 40)
        .map(([dir, n]) => `${dir}: ${n} test files`)
        .join('\n')
}

async function routes(
    git: ReturnType<typeof gitAt>,
    ref: string,
): Promise<string> {
    const out = await git([
        'grep',
        '-I',
        '-n',
        '--no-color',
        '-E',
        ROUTE_PATTERN,
        ref,
        '--',
        ':!*test*',
        ':!*spec*',
        ':!*.md',
        ':!*lock*',
    ])
    const prefix = `${ref}:`
    const hits = out.stdout
        .split('\n')
        .filter(Boolean)
        .map((line) =>
            (line.startsWith(prefix) ? line.slice(prefix.length) : line).slice(
                0,
                160,
            ),
        )
    if (hits.length === 0) return 'none found by simple pattern matching'
    const lines = hits.slice(0, MAX_ROUTES)
    if (hits.length > lines.length)
        lines.push(`... and ${hits.length - lines.length} more`)
    return lines.join('\n')
}

type FindingRow = {
    id: string
    state: string
    detector: string
    kind: string
    title: string
    evidence: string
    reason: string | null
    until: string | null
}

function place(evidence: string): string {
    try {
        const e = JSON.parse(evidence) as {
            file?: string
            lineStart?: number
            lineEnd?: number
        } | null
        return e?.file ? ` (${e.file}:${e.lineStart}-${e.lineEnd})` : ''
    } catch {
        return ''
    }
}

export function findingsSection(
    db: Db,
    appId: string,
    now: Date,
): { open: string; settled: string } {
    const rows = db
        .query<FindingRow, [string]>(
            `SELECT id, state, detector, kind, title, evidence, dismiss_reason AS reason, dismiss_until AS until
             FROM findings WHERE app_id = ? AND state IN ('open', 'queued', 'fixing', 'proposed', 'needs_you', 'gave_up', 'dismissed')
             ORDER BY detector, id`,
        )
        .all(appId)
    const open: string[] = []
    const settled: string[] = []
    for (const row of rows) {
        const line = `${row.detector} ${row.kind}${place(row.evidence)}: ${row.title.replace(/\s+/g, ' ').slice(0, 140)}`
        if (row.state !== 'dismissed') open.push(`[${row.state}] ${line}`)
        else if (!row.until || Date.parse(row.until) > now.getTime())
            settled.push(
                `${line}\n  owner's reason: ${row.reason ?? 'none given'}`,
            )
    }
    return {
        open: open.join('\n') || 'none',
        settled: settled.join('\n') || 'none',
    }
}

export async function buildDossier(
    ctx: Ctx,
    db: Db,
    input: {
        appId: string
        dir: string
        ref: string
        now: Date
        history?: boolean
        errors?: string
    },
): Promise<Dossier> {
    const git = gitAt(ctx, input.dir)
    const entries = await tree(git, input.ref)
    const present = new Set(entries.map((e) => e.path))
    const sections: [string, string][] = []
    sections.push(['Files (path and size in bytes)', treeSection(entries)])
    for (const name of MANIFESTS)
        if (present.has(name)) {
            const text = await show(git, input.ref, name, 3000)
            if (text) sections.push([`Manifest ${name}`, text])
        }
    const readme = READMES.find((name) => present.has(name))
    if (readme) {
        const text = await show(git, input.ref, readme, 5000)
        if (text) sections.push([`README (${readme})`, text])
    }
    sections.push([
        'Routes and commands (found by pattern matching, not exhaustive)',
        await routes(git, input.ref),
    ])
    const log = await git([
        'log',
        '-30',
        ...(input.history ? ['--name-only', '--format=# %s'] : ['--format=%s']),
        input.ref,
    ])
    sections.push([
        'Last 30 commit subjects',
        log.stdout.trim().slice(0, 8000) || 'none',
    ])
    if (input.errors) sections.push(['Errors', input.errors])
    sections.push(['Test layout', testLayout(entries)])
    const found = findingsSection(db, input.appId, input.now)
    sections.push(['Open findings', found.open])
    sections.push([
        'Settled by the owner (dismissed or rejected)',
        found.settled,
    ])
    const text = sections
        .map(
            ([title, body]) =>
                `## ${title}\n${escapeTags(redact(body)).trimEnd()}`,
        )
        .join('\n\n')
    return { text, hash: createHash('sha256').update(text).digest('hex') }
}
