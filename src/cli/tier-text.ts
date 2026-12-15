import { WIDTH, table, wrap } from './format.ts'

export type TierRow = {
    cells: string[]
    name: string
    tier: string
    why: string[]
}

export function tierTable(head: string[], rows: TierRow[]): string {
    const out = [table([head, ...rows.map((row) => row.cells)])]
    const reasons = rows.filter((row) => row.why.length > 0)
    if (reasons.length > 0) {
        out.push('', 'Why each tier:')
        for (const row of reasons)
            out.push(
                wrap(
                    `  ${row.name} (${row.tier}): ${row.why.join('; ')}`,
                    WIDTH - 2,
                ).replaceAll('\n', '\n    '),
            )
    }
    return out.join('\n')
}

export function archivedLines(
    archived: { name: string; path: string; why: string[] }[],
): string[] {
    if (archived.length === 0) return []
    return [
        `skipped: archived (${archived.length}); add one with \`maintain add <path>\``,
        ...archived.map((a) => `  ${a.name}: ${a.why.join('; ')}  ${a.path}`),
    ]
}
