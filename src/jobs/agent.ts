import { render } from '../agent/run.ts'
import { rulesBlock } from '../agent/prompt.ts'
import type { JsonSchema } from '../agent/schema.ts'
import { subjectOf } from '../review/identity.ts'
import { type Git, spanProblem } from '../review/grounding.ts'
import type { DropReason } from '../review/types.ts'
import agentPrompt from './prompts/agent.md' with { type: 'text' }
import { type AgentJob, MAX_AGENT_ITEMS } from './types.ts'

export const ITEM_SEVERITIES = ['high', 'medium', 'low', 'info'] as const

export type JobItem = {
    title: string
    why: string
    file: string
    lineStart: number
    lineEnd: number
    quote: string
    severity: (typeof ITEM_SEVERITIES)[number]
}

export type JobDrops = Record<string, number>

export const JOB_SCHEMA: JsonSchema = {
    type: 'object',
    additionalProperties: false,
    required: ['items'],
    properties: {
        items: {
            type: 'array',
            items: {
                type: 'object',
                additionalProperties: false,
                required: [
                    'title',
                    'why',
                    'file',
                    'lineStart',
                    'lineEnd',
                    'quote',
                    'severity',
                ],
                properties: {
                    title: { type: 'string' },
                    why: { type: 'string' },
                    file: { type: 'string' },
                    lineStart: { type: 'number' },
                    lineEnd: { type: 'number' },
                    quote: { type: 'string' },
                    severity: { type: 'string', enum: ITEM_SEVERITIES },
                },
            },
        },
    },
}

export function jobPrompt(
    job: AgentJob,
    question: string,
    dossier: string,
    rules: readonly string[] = [],
): string {
    return (
        rulesBlock(rules)
        + render(agentPrompt, {
            question: question.trim(),
            paths: job.paths.join(', '),
            dossier,
        })
    )
}

function parse(value: unknown): JobItem | null {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null
    const o = value as Record<string, unknown>
    const text = (key: string): string | null =>
        typeof o[key] === 'string' && (o[key] as string).trim() ?
            (o[key] as string)
        :   null
    const title = text('title')
    const why = text('why')
    const file = text('file')
    const quote = text('quote')
    const { lineStart, lineEnd, severity } = o
    if (
        !title
        || !why
        || !file
        || !quote
        || !Number.isInteger(lineStart)
        || !Number.isInteger(lineEnd)
        || !ITEM_SEVERITIES.includes(severity as never)
    )
        return null
    return {
        title,
        why,
        file,
        quote,
        lineStart: lineStart as number,
        lineEnd: lineEnd as number,
        severity: severity as JobItem['severity'],
    }
}

export async function groundItems(
    git: Git,
    ref: string,
    job: AgentJob,
    raw: unknown[],
    drops: JobDrops,
): Promise<JobItem[]> {
    const drop = (reason: string): void => {
        drops[reason] = (drops[reason] ?? 0) + 1
    }
    const globs = job.paths.map((pattern) => new Bun.Glob(pattern))
    const files = new Map<string, string[] | DropReason>()
    const kept: JobItem[] = []
    const seen = new Set<string>()
    for (const value of raw) {
        const item = parse(value)
        if (!item) {
            drop('invalid')
            continue
        }
        const reason = await spanProblem(git, ref, files, item)
        if (reason) {
            drop(reason)
            continue
        }
        if (!globs.some((glob) => glob.match(item.file))) {
            drop('scope')
            continue
        }
        const key = subjectOf(item.file, item.quote)
        if (seen.has(key)) {
            drop('repeat')
            continue
        }
        seen.add(key)
        kept.push(item)
    }
    return kept
}

export function capItems(items: JobItem[], drops: JobDrops): JobItem[] {
    const ordered = items
        .map((item, index) => ({ item, index }))
        .toSorted(
            (a, b) =>
                ITEM_SEVERITIES.indexOf(a.item.severity)
                    - ITEM_SEVERITIES.indexOf(b.item.severity)
                || a.index - b.index,
        )
        .map(({ item }) => item)
    if (ordered.length > MAX_AGENT_ITEMS)
        drops.cap = (drops.cap ?? 0) + ordered.length - MAX_AGENT_ITEMS
    return ordered.slice(0, MAX_AGENT_ITEMS)
}
