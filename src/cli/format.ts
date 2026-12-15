export type Style = { color: boolean }

const CODES = { red: 31, yellow: 33, green: 32, dim: 2, bold: 1, cyan: 36 }

export function paint(
    style: Style,
    name: keyof typeof CODES,
    text: string,
): string {
    return style.color ? `\x1b[${CODES[name]}m${text}\x1b[0m` : text
}

// Pads on the plain text, so ANSI codes in a cell do not break the alignment.
export function table(
    rows: string[][],
    plain: (cell: string) => string = (c) => c,
): string {
    const widths: number[] = []
    for (const row of rows)
        row.forEach((cell, i) => {
            widths[i] = Math.max(widths[i] ?? 0, plain(cell).length)
        })
    return rows
        .map((row) =>
            row
                .map((cell, i) =>
                    i === row.length - 1 ?
                        cell
                    :   cell
                        + ' '.repeat((widths[i] ?? 0) - plain(cell).length),
                )
                .join('  ')
                .trimEnd(),
        )
        .join('\n')
}

export function stripAnsi(text: string): string {
    // eslint-disable-next-line no-control-regex
    return text.replace(/\x1b\[[0-9;]*m/g, '')
}

export function ago(iso: string | null, now: Date): string {
    if (!iso) return 'never'
    const seconds = Math.max(
        0,
        Math.round((now.getTime() - new Date(iso).getTime()) / 1000),
    )
    if (seconds < 60) return 'just now'
    if (seconds < 3600) return `${Math.floor(seconds / 60)}m ago`
    if (seconds < 86400) return `${Math.floor(seconds / 3600)}h ago`
    return `${Math.floor(seconds / 86400)}d ago`
}

export function until(iso: string | null, now: Date): string {
    if (!iso) return '-'
    const seconds = Math.round((Date.parse(iso) - now.getTime()) / 1000)
    if (seconds <= 0) return 'now'
    if (seconds < 3600) return `in ${Math.ceil(seconds / 60)}m`
    if (seconds < 86400) return `in ${Math.floor(seconds / 3600)}h`
    return `in ${Math.floor(seconds / 86400)}d`
}
