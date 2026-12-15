import { ConfigError } from './errors.ts'

export type Table = Record<string, unknown>

export function isTable(value: unknown): value is Table {
    return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function fail(file: string, key: string, expected: string): never {
    throw new ConfigError(`${file}: ${key} must be ${expected}`)
}

export function parseToml(file: string, text: string): Table {
    try {
        return Bun.TOML.parse(text) as Table
    } catch (error) {
        throw new ConfigError(
            `${file}: not valid TOML (${(error as Error).message})`,
        )
    }
}

export function rejectUnknown(
    file: string,
    table: Table,
    prefix: string,
    known: readonly string[],
): void {
    for (const key of Object.keys(table))
        if (!known.includes(key))
            throw new ConfigError(`${file}: unknown key ${prefix}${key}`)
}
