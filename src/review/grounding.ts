import type { Ctx } from '../core/ctx.ts'
import { normalise } from './identity.ts'
import {
    CAPS,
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
    }
}

export function safePath(file: string): boolean {
    if (file.startsWith('/') || file.startsWith('~')) return false
    if (/[\0\\]/.test(file) || /^[a-zA-Z]:/.test(file)) return false
    return !file.split('/').some((part) => part === '..' || part === '')
}

type Git = (args: string[]) => Promise<{ code: number | null; stdout: string }>

export function gitAt(ctx: Ctx, dir: string): Git {
    return (args) =>
        ctx.exec('git', args, {
            cwd: dir,
            cleanEnv: false,
            env: { GIT_TERMINAL_PROMPT: '0' },
        })
}

async function blobLines(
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
        if (!safePath(item.file)) {
            drop('path')
            continue
        }
        if (!files.has(item.file))
            files.set(item.file, await blobLines(git, ref, item.file))
        const lines = files.get(item.file) as string[] | DropReason
        if (typeof lines === 'string') {
            drop(lines)
            continue
        }
        if (
            item.lineStart < 1
            || item.lineEnd < item.lineStart
            || item.lineEnd - item.lineStart >= MAX_SPAN
            || item.lineEnd > lines.length
        ) {
            drop('range')
            continue
        }
        const quote = normalise(item.quote)
        const span = normalise(
            lines.slice(item.lineStart - 1, item.lineEnd).join('\n'),
        )
        if (quote.length < MIN_QUOTE || !span.includes(quote)) {
            drop('quote')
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
): T[] {
    const rank = (entry: T): number =>
        SEVERITY_ORDER.indexOf(entry.item.severity)
    const ordered = kept
        .map((entry, index) => ({ entry, index }))
        .toSorted((a, b) => rank(a.entry) - rank(b.entry) || a.index - b.index)
        .map(({ entry }) => entry)
    const cap = CAPS[kind]
    if (ordered.length > cap)
        drops.cap = (drops.cap ?? 0) + ordered.length - cap
    return ordered.slice(0, cap)
}

export function totalDropped(drops: Drops): number {
    return Object.values(drops).reduce((n, v) => n + (v ?? 0), 0)
}
