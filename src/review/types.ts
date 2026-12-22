export const REVIEW_KINDS = ['security', 'health', 'ideas', 'bugs'] as const
export type ReviewKind = (typeof REVIEW_KINDS)[number]

export const CAPS: Record<ReviewKind, number> = {
    security: 10,
    health: 5,
    ideas: 3,
    bugs: 5,
}

export const ITEM_SEVERITIES = ['low', 'medium', 'high', 'info'] as const
export const ITEM_SIZES = ['small', 'medium', 'large'] as const

export type ReviewItem = {
    kind: ReviewKind
    title: string
    why: string
    file: string
    lineStart: number
    lineEnd: number
    quote: string
    severity: (typeof ITEM_SEVERITIES)[number]
    size: (typeof ITEM_SIZES)[number]
    where?: string
    check?: Check
}

export const CHECK_RUNTIMES = ['bun', 'node', 'python3'] as const
export type Check = {
    runtime: (typeof CHECK_RUNTIMES)[number]
    script: string
}

export const FINDING_KIND: Record<ReviewKind, string> = {
    security: 'security',
    health: 'health',
    ideas: 'idea',
    bugs: 'bug',
}

export const DROP_REASONS = [
    'invalid',
    'kind',
    'path',
    'file',
    'range',
    'quote',
    'settled',
    'known',
    'repeat',
    'cap',
    'refuted',
    'size',
] as const
export type DropReason = (typeof DROP_REASONS)[number]
export type Drops = Partial<Record<DropReason, number>>
