import type { Written } from '../core/types.ts'

export type JsonSchema = {
    type?: 'object' | 'array' | 'string' | 'number' | 'boolean' | 'null'
    anyOf?: readonly JsonSchema[]
    enum?: readonly unknown[]
    required?: readonly string[]
    properties?: Record<string, JsonSchema>
    items?: JsonSchema
    additionalProperties?: false
}

export function validate(
    schema: JsonSchema,
    value: unknown,
    path = '$',
): string | null {
    if (schema.enum && !schema.enum.includes(value))
        return `${path} must be one of ${schema.enum.join(', ')}`
    const actual =
        Array.isArray(value) ? 'array'
        : value === null ? 'null'
        : typeof value
    if (schema.type && actual !== schema.type)
        return `${path} must be ${schema.type}`
    if (schema.type === 'object') {
        const object = value as Record<string, unknown>
        for (const key of schema.required ?? [])
            if (!(key in object)) return `${path}.${key} is missing`
        for (const [key, sub] of Object.entries(schema.properties ?? {}))
            if (key in object) {
                const problem = validate(sub, object[key], `${path}.${key}`)
                if (problem) return problem
            }
    }
    if (schema.type === 'array' && schema.items)
        for (const [i, item] of (value as unknown[]).entries()) {
            const problem = validate(schema.items, item, `${path}[${i}]`)
            if (problem) return problem
        }
    return null
}

// Whether a change touches what always waits for the owner: only a plain "no" says it does not.
export type Touches = { money?: string; people?: string }

// Nothing in it is required, so that a missing answer holds the change instead of failing it.
export const TOUCHES: JsonSchema = {
    type: 'object',
    additionalProperties: false,
    properties: { money: { type: 'string' }, people: { type: 'string' } },
}

export type FixVerdict = {
    status: 'fixed' | 'cannot_fix' | 'needs_human'
    summary: string
    filesChanged: string[]
    commandsRun: string[]
    plan?: string
    question?: string
    answers?: string[]
    page?: string
    planted?: string
    noticed?: string[]
    says?: Written
    touches?: Touches
}

export const FIX_SCHEMA: JsonSchema = {
    type: 'object',
    additionalProperties: false,
    required: ['status', 'summary', 'filesChanged', 'commandsRun'],
    properties: {
        status: {
            type: 'string',
            enum: ['fixed', 'cannot_fix', 'needs_human'],
        },
        summary: { type: 'string' },
        filesChanged: { type: 'array', items: { type: 'string' } },
        commandsRun: { type: 'array', items: { type: 'string' } },
        plan: { type: 'string' },
        question: { type: 'string' },
        answers: { type: 'array', items: { type: 'string' } },
        page: { type: 'string' },
        planted: { type: 'string' },
        noticed: { type: 'array', items: { type: 'string' } },
        // Nothing in it is required or listed, so a clumsy one never fails the change.
        says: {
            type: 'object',
            additionalProperties: false,
            properties: {
                title: { type: 'string' },
                body: { type: 'string' },
                what: { type: 'string' },
                ifNo: { type: 'string' },
                advice: { type: 'string' },
            },
        },
        touches: TOUCHES,
    },
}
