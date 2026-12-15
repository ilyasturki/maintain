import { plainReason } from '../notify/text.ts'
export type Style = { color: boolean }

const CODES = { red: 31, yellow: 33, green: 32, dim: 2, bold: 1, cyan: 36 }

export function paint(
    style: Style,
    name: keyof typeof CODES,
    text: string,
): string {
    return style.color ? `\x1b[${CODES[name]}m${text}\x1b[0m` : text
}

export const WIDTH = 80
const MIN_COLUMN = 12

export function elide(text: string, width: number): string {
    if (text.length <= width) return text
    const head = Math.ceil((width - 1) / 2)
    const tail = Math.floor((width - 1) / 2)
    return `${text.slice(0, head)}…${tail > 0 ? text.slice(-tail) : ''}`
}

// Pads on the plain text, so ANSI codes in a cell do not break the alignment.
// The widest column gives up space (its middle is elided) to keep rows within `max`.
export function table(
    rows: string[][],
    plain: (cell: string) => string = (c) => c,
    max = WIDTH,
): string {
    const widths: number[] = []
    for (const row of rows)
        row.forEach((cell, i) => {
            widths[i] = Math.max(widths[i] ?? 0, plain(cell).length)
        })
    const gaps = Math.max(0, widths.length - 1) * 2
    const excess = widths.reduce((n, w) => n + w, 0) + gaps - max
    let flex = -1
    if (excess > 0) {
        flex = widths.indexOf(Math.max(...widths))
        widths[flex] = Math.max(MIN_COLUMN, (widths[flex] as number) - excess)
    }
    const fit = (cell: string, i: number): string =>
        i === flex && plain(cell) === cell ?
            elide(cell, widths[i] as number)
        :   cell
    return rows
        .map((row) =>
            row
                .map((raw, i) => {
                    const cell = fit(raw, i)
                    return i === row.length - 1 ?
                            cell
                        :   cell
                                + ' '.repeat(
                                    Math.max(
                                        0,
                                        (widths[i] ?? 0) - plain(cell).length,
                                    ),
                                )
                })
                .join('  ')
                .trimEnd(),
        )
        .join('\n')
}

export function wrap(text: string, width = WIDTH): string {
    return text
        .split('\n')
        .map((line) => {
            if (line.length <= width) return line
            const indent = /^\s*/.exec(line)?.[0] ?? ''
            const out: string[] = []
            let current = indent
            const room = Math.max(MIN_COLUMN, width - indent.length)
            const words = line
                .trim()
                .split(/\s+/)
                .flatMap((word) =>
                    word.length > room ?
                        (word.match(new RegExp(`.{1,${room}}`, 'gs')) ?? [])
                    :   [word],
                )
            for (const word of words) {
                const next =
                    current.trim() === '' ? indent + word : `${current} ${word}`
                if (next.length > width && current.trim() !== '') {
                    out.push(current)
                    current = indent + word
                } else current = next
            }
            out.push(current)
            return out.join('\n')
        })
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

export function couldNotRunLines(
    runs: {
        ok: boolean
        error?: string | null
        detector: string
        appId: string
    }[],
): string[] {
    const out: string[] = []
    const causes = new Map<string, { checks: Set<string>; apps: Set<string> }>()
    for (const run of runs) {
        if (run.ok) continue
        const reason = plainReason(run.error ?? null)
        const cause = causes.get(reason) ?? {
            checks: new Set<string>(),
            apps: new Set<string>(),
        }
        cause.checks.add(run.detector)
        cause.apps.add(run.appId)
        causes.set(reason, cause)
    }
    for (const [reason, cause] of causes)
        out.push(
            `${cause.checks.size} check${cause.checks.size === 1 ? '' : 's'} could not run on ${cause.apps.size} app${cause.apps.size === 1 ? '' : 's'}: ${reason}`,
        )
    return out
}
