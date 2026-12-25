import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { mkdirSync, writeFileSync } from './disk.ts'
import { ConfigError } from './errors.ts'
import { type Table, isTable, parseToml } from './toml.ts'

type Value = string | number | boolean

const HEADER = /^\s*\[\[?\s*([^\]]+?)\s*\]\]?\s*(?:#.*)?$/

function literal(value: Value): string {
    return typeof value === 'string' ? JSON.stringify(value) : String(value)
}

function keyOf(key: string): string {
    return /^[A-Za-z0-9_-]+$/.test(key) ? key : JSON.stringify(key)
}

function headerName(path: string[]): string {
    return path.map(keyOf).join('.')
}

function headerPath(line: string): string | null {
    const match = HEADER.exec(line)
    if (!match) return null
    return (match[1] as string)
        .split('.')
        .map((part) => part.trim().replace(/^"(.*)"$/, '$1'))
        .join('.')
}

function merged(
    base: Table,
    path: string[],
    entries: Record<string, Value>,
): Table {
    const out: Table = structuredClone(base)
    let at = out
    for (const part of path) {
        const next = at[part]
        if (isTable(next)) at = next
        else {
            const created: Table = {}
            at[part] = created
            at = created
        }
    }
    Object.assign(at, entries)
    return out
}

function canon(value: unknown): string {
    return JSON.stringify(value, (_key, entry) =>
        isTable(entry) ?
            Object.fromEntries(
                Object.entries(entry).toSorted(([a], [b]) =>
                    a.localeCompare(b),
                ),
            )
        :   entry,
    )
}

function inline(value: unknown): string {
    if (Array.isArray(value)) return `[${value.map(inline).join(', ')}]`
    if (isTable(value))
        return `{ ${Object.entries(value)
            .map(([key, entry]) => `${keyOf(key)} = ${inline(entry)}`)
            .join(', ')} }`
    return literal(value as Value)
}

function stringify(table: Table, path: string[] = []): string {
    const plain = Object.entries(table).filter(([, value]) => !isTable(value))
    const nested = Object.entries(table).filter(([, value]) => isTable(value))
    const lines: string[] = []
    if (path.length > 0 && (plain.length > 0 || nested.length === 0))
        lines.push(`[${headerName(path)}]`)
    for (const [key, value] of plain)
        lines.push(`${keyOf(key)} = ${inline(value)}`)
    const blocks = [lines.join('\n')].filter(Boolean)
    for (const [key, value] of nested)
        blocks.push(stringify(value as Table, [...path, key]))
    return blocks.join('\n\n')
}

function editInPlace(
    text: string,
    path: string[],
    entries: Record<string, Value>,
): string | null {
    const lines = text.split('\n')
    const wanted = path.join('.')
    const start = lines.findIndex((line) => headerPath(line) === wanted)
    if (start < 0 || /^\s*\[\[/.test(lines[start] as string)) return null
    let end = lines.findIndex(
        (line, index) => index > start && headerPath(line) !== null,
    )
    if (end < 0) end = lines.length
    const pending = new Map(Object.entries(entries))
    for (let index = start + 1; index < end; index++) {
        const key = /^\s*("[^"]+"|[A-Za-z0-9_-]+)\s*=/.exec(
            lines[index] as string,
        )?.[1]
        const bare = key?.replace(/^"(.*)"$/, '$1')
        if (bare !== undefined && pending.has(bare)) {
            lines[index] =
                `${keyOf(bare)} = ${literal(pending.get(bare) as Value)}`
            pending.delete(bare)
        }
    }
    const added = [...pending].map(
        ([key, value]) => `${keyOf(key)} = ${literal(value)}`,
    )
    lines.splice(start + 1, 0, ...added)
    return lines.join('\n')
}

export function setConfigKeys(
    text: string | null,
    path: string[],
    entries: Record<string, Value>,
    file = 'config.toml',
): string {
    const before = text ?? ''
    const parsed = before.trim() === '' ? {} : parseToml(file, before)
    const expected = merged(parsed, path, entries)
    const attempts = [
        () => editInPlace(before, path, entries),
        () =>
            `${before.replace(/\n*$/, '')}${before.trim() === '' ? '' : '\n\n'}[${headerName(path)}]\n${Object.entries(
                entries,
            )
                .map(([key, value]) => `${keyOf(key)} = ${literal(value)}`)
                .join('\n')}\n`,
        () => `${stringify(expected)}\n`,
    ]
    for (const attempt of attempts) {
        const next = attempt()
        if (next === null) continue
        try {
            if (canon(parseToml(file, next)) === canon(expected))
                return next.endsWith('\n') ? next : `${next}\n`
        } catch {
            continue
        }
    }
    throw new ConfigError(`${file}: cannot add ${headerName(path)} safely`)
}

export function writeConfigKeys(
    configDir: string,
    path: string[],
    entries: Record<string, Value>,
): void {
    const file = join(configDir, 'config.toml')
    const text = existsSync(file) ? readFileSync(file, 'utf8') : null
    const next = setConfigKeys(text, path, entries, file)
    mkdirSync(configDir, { recursive: true })
    writeFileSync(file, next)
}
