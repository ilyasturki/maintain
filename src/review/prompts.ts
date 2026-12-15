import { untrusted } from '../agent/untrusted.ts'
import { createHash } from 'node:crypto'
import { render } from '../agent/run.ts'
import type { JsonSchema } from '../agent/schema.ts'
import health from './prompts/health.md' with { type: 'text' }
import ideas from './prompts/ideas.md' with { type: 'text' }
import security from './prompts/security.md' with { type: 'text' }
import { ITEM_SEVERITIES, ITEM_SIZES, type ReviewKind } from './types.ts'

export type PromptFile = {
    kind: ReviewKind
    version: number
    hash: string
    text: string
}

function load(kind: ReviewKind, source: string): PromptFile {
    const match = /^<!-- version: (\d+) -->\n/.exec(source)
    if (!match) throw new Error(`the ${kind} prompt has no version line`)
    return {
        kind,
        version: Number(match[1]),
        hash: createHash('sha256').update(source).digest('hex'),
        text: source.slice(match[0].length),
    }
}

export const PROMPTS: Record<ReviewKind, PromptFile> = {
    security: load('security', security),
    health: load('health', health),
    ideas: load('ideas', ideas),
}

export function reviewPrompt(kind: ReviewKind, dossier: string): string {
    return render(PROMPTS[kind].text, { dossier: untrusted(dossier, 80_000) })
}

export const REVIEW_SCHEMA: JsonSchema = {
    type: 'object',
    required: ['items'],
    properties: {
        items: {
            type: 'array',
            items: {
                type: 'object',
                required: [
                    'kind',
                    'title',
                    'why',
                    'file',
                    'lineStart',
                    'lineEnd',
                    'quote',
                    'severity',
                    'size',
                ],
                properties: {
                    kind: { enum: ['security', 'health', 'ideas'] },
                    title: { type: 'string' },
                    why: { type: 'string' },
                    file: { type: 'string' },
                    lineStart: { type: 'number' },
                    lineEnd: { type: 'number' },
                    quote: { type: 'string' },
                    severity: { enum: ITEM_SEVERITIES },
                    size: { enum: ITEM_SIZES },
                },
            },
        },
    },
}
