import { createHash } from 'node:crypto'

export function normalise(text: string): string {
    return text.replace(/\s+/g, ' ').trim()
}

const sha = (text: string): string =>
    createHash('sha256').update(text).digest('hex')

export function subjectOf(file: string, quote: string): string {
    return `${file}#${sha(normalise(quote)).slice(0, 16)}`
}

function tokens(text: string): Set<string> {
    return new Set(
        normalise(text)
            .split(/[^\w]+/)
            .filter(Boolean),
    )
}

export function overlap(a: string, b: string): number {
    const left = tokens(a)
    const right = tokens(b)
    if (left.size === 0 || right.size === 0) return 0
    let shared = 0
    for (const token of left) if (right.has(token)) shared++
    return shared / (left.size + right.size - shared)
}

export const OVERLAP_THRESHOLD = 0.6
