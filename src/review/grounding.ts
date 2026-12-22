import { isRepoPath } from '../core/inside.ts'
import type { Ctx } from '../core/ctx.ts'
import { safeGit } from '../core/git.ts'
import { normalise } from './identity.ts'
import {
    CAPS,
    CHECK_RUNTIMES,
    type Check,
    type DropReason,
    type Drops,
    ITEM_SEVERITIES,
    ITEM_SIZES,
    REVIEW_KINDS,
    type ReviewItem,
    type ReviewKind,
} from './types.ts'

const SEVERITY_ORDER = ['high', 'medium', 'low', 'info']
const MIN_QUOTE = 8
const MAX_SPAN = 40

function parseCheck(value: unknown): Check | undefined {
    const o = value as Partial<Check> | null | undefined
    return (
            CHECK_RUNTIMES.includes(o?.runtime as never)
                && typeof o?.script === 'string'
                && o.script.trim()
                && o.script.length <= 4000
        ) ?
            { runtime: o.runtime as Check['runtime'], script: o.script }
        :   undefined
}

export function parseItem(value: unknown): ReviewItem | null {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null
    const o = value as Record<string, unknown>
    const text = (key: string): string | null =>
        typeof o[key] === 'string' && (o[key] as string).trim() ?
            (o[key] as string)
        :   null
    const kind = o.kind
    const title = text('title')
    const why = text('why')
    const file = text('file')
    const quote = text('quote')
    const { lineStart, lineEnd, severity, size } = o
    const where = text('where')
    const check = parseCheck(o.check)
    if (
        !REVIEW_KINDS.includes(kind as ReviewKind)
        || !title
        || !why
        || !file
        || !quote
        || !Number.isInteger(lineStart)
        || !Number.isInteger(lineEnd)
        || !ITEM_SEVERITIES.includes(severity as never)
        || !ITEM_SIZES.includes(size as never)
        || (kind === 'ideas' && !where)
    )
        return null
    return {
        kind: kind as ReviewKind,
        title,
        why,
        file,
        lineStart: lineStart as number,
        lineEnd: lineEnd as number,
        quote,
        severity: severity as ReviewItem['severity'],
        size: size as ReviewItem['size'],
        ...(where ? { where } : {}),
        ...(check && kind === 'bugs' ? { check } : {}),
    }
}

export type Git = (
    args: string[],
) => Promise<{ code: number | null; stdout: string }>

export function gitAt(ctx: Ctx, dir: string): Git {
    return (args) => safeGit(ctx, dir, args)
}

export async function blobLines(
    git: Git,
    ref: string,
    file: string,
): Promise<string[] | DropReason> {
    const entry = await git(['ls-tree', ref, '--', file])
    const match = /^(\d+) blob [0-9a-f]+\t/.exec(entry.stdout)
    if (entry.code !== 0 || !match) return 'file'
    if (match[1] === '120000' || match[1] === '160000') return 'path'
    const shown = await git(['show', `${ref}:${file}`])
    if (shown.code !== 0) return 'file'
    if (shown.stdout.includes('\0')) return 'file'
    return shown.stdout.split('\n')
}

export type Span = {
    file: string
    lineStart: number
    lineEnd: number
    quote: string
}

// Where the quoted text really is, the nearest to the line that was named.
function findQuote(
    lines: string[],
    quote: string,
    near: number,
): { lineStart: number; lineEnd: number } | null {
    const holds = (from: number, to: number): boolean =>
        normalise(lines.slice(from, to).join('\n')).includes(quote)
    let best: { lineStart: number; lineEnd: number } | null = null
    for (let start = 0; start < lines.length; start++) {
        const last = Math.min(lines.length, start + MAX_SPAN)
        if (!holds(start, last)) continue
        let end = start + 1
        while (!holds(start, end)) end++
        if (holds(start + 1, end)) continue
        if (
            !best
            || Math.abs(start + 1 - near) < Math.abs(best.lineStart - near)
        )
            best = { lineStart: start + 1, lineEnd: end }
    }
    return best
}

// Moves the span to where its quote is when the model named other lines.
export async function spanProblem(
    git: Git,
    ref: string,
    files: Map<string, string[] | DropReason>,
    span: Span,
): Promise<DropReason | null> {
    if (!isRepoPath(span.file)) return 'path'
    if (!files.has(span.file))
        files.set(span.file, await blobLines(git, ref, span.file))
    const lines = files.get(span.file) as string[] | DropReason
    if (typeof lines === 'string') return lines
    const quote = normalise(span.quote)
    const named =
        span.lineStart >= 1
        && span.lineEnd >= span.lineStart
        && span.lineEnd - span.lineStart < MAX_SPAN
        && span.lineEnd <= lines.length
    const there =
        named
        && normalise(
            lines.slice(span.lineStart - 1, span.lineEnd).join('\n'),
        ).includes(quote)
    if (quote.length >= MIN_QUOTE) {
        if (there) return null
        const found = findQuote(lines, quote, span.lineStart)
        if (found) {
            Object.assign(span, found)
            return null
        }
    }
    return named ? 'quote' : 'range'
}

export async function ground(
    ctx: Ctx,
    dir: string,
    ref: string,
    kind: ReviewKind,
    raw: unknown[],
    drops: Drops,
): Promise<ReviewItem[]> {
    const git = gitAt(ctx, dir)
    const drop = (reason: DropReason): void => {
        drops[reason] = (drops[reason] ?? 0) + 1
    }
    const files = new Map<string, string[] | DropReason>()
    const kept: ReviewItem[] = []
    for (const value of raw) {
        const item = parseItem(value)
        if (!item) {
            drop('invalid')
            continue
        }
        if (item.kind !== kind) {
            drop('kind')
            continue
        }
        if (kind === 'ideas' && item.size !== 'small') {
            drop('size')
            continue
        }
        const reason = await spanProblem(git, ref, files, item)
        if (reason) {
            drop(reason)
            continue
        }
        kept.push(item)
    }
    return kept
}

export function capItems<T extends { item: ReviewItem }>(
    kept: T[],
    kind: ReviewKind,
    drops: Drops,
    cap = CAPS[kind],
): T[] {
    const rank = (entry: T): number =>
        SEVERITY_ORDER.indexOf(entry.item.severity)
    const ordered = kept
        .map((entry, index) => ({ entry, index }))
        .toSorted((a, b) => rank(a.entry) - rank(b.entry) || a.index - b.index)
        .map(({ entry }) => entry)
    if (ordered.length > cap)
        drops.cap = (drops.cap ?? 0) + ordered.length - cap
    return ordered.slice(0, cap)
}

export function totalDropped(drops: Drops): number {
    return Object.values(drops).reduce((n, v) => n + (v ?? 0), 0)
}
