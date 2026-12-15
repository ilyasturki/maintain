import { GH_NO_ANSWER } from '../detectors/ci/gh.ts'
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
const MIN_WRAPPED = 24
const MIN_SQUEEZED = 6

let currentWidth = WIDTH

export function setTableWidth(width: number): void {
    currentWidth =
        Number.isFinite(width) && width >= 40 ? Math.floor(width) : WIDTH
}

export function plural(n: number, one: string, many = `${one}s`): string {
    return `${n} ${n === 1 ? one : many}`
}

export function cutAtWord(text: string, width: number): string {
    if (text.length <= width) return text
    const room = Math.max(1, width - 1)
    const head = text.slice(0, room + 1)
    const space = head.lastIndexOf(' ')
    const cut =
        space >= Math.floor(room / 3) ?
            head.slice(0, space)
        :   text.slice(0, room)
    return `${cut.trimEnd().replace(/[,;:-]$/, '')}…`
}

export function wrapCell(text: string, width: number): string[] {
    const lines: string[] = []
    let current = ''
    for (const raw of text.split(/\s+/).filter(Boolean)) {
        let word = raw
        while (word.length > width) {
            if (current) {
                lines.push(current)
                current = ''
            }
            lines.push(word.slice(0, width))
            word = word.slice(width)
        }
        if (!current) current = word
        else if (current.length + 1 + word.length <= width)
            current += ` ${word}`
        else {
            lines.push(current)
            current = word
        }
    }
    if (current) lines.push(current)
    return lines.length > 0 ? lines : ['']
}

// Pads on the plain text, so ANSI codes in a cell do not break the alignment.
// Over the terminal width, the widest plain columns are cut at a word; the
// columns in `wrapCols` keep every word and continue on the next line instead.
export function table(
    rows: string[][],
    plain: (cell: string) => string = (c) => c,
    wrapCols: number[] = [],
): string {
    const widths: number[] = []
    for (const row of rows)
        row.forEach((cell, i) => {
            widths[i] = Math.max(widths[i] ?? 0, plain(cell).length)
        })
    const gaps = Math.max(0, widths.length - 1) * 2
    let excess = widths.reduce((n, w) => n + w, 0) + gaps - currentWidth
    const shrink = (pick: (i: number) => boolean, floor: number): boolean => {
        let widest = -1
        widths.forEach((w, i) => {
            if (
                pick(i)
                && w > floor
                && (widest < 0 || w > (widths[widest] as number))
            )
                widest = i
        })
        if (widest < 0) return false
        const by = Math.min(excess, (widths[widest] as number) - floor)
        widths[widest] = (widths[widest] as number) - by
        excess -= by
        return true
    }
    for (;;) {
        if (excess <= 0) break
        if (shrink((i) => !wrapCols.includes(i), MIN_COLUMN)) continue
        if (shrink((i) => wrapCols.includes(i), MIN_WRAPPED)) continue
        if (shrink(() => true, MIN_SQUEEZED)) continue
        break
    }
    const out: string[] = []
    for (const row of rows) {
        const cells = row.map((raw, i): string[] => {
            const width = widths[i] as number
            if (plain(raw) !== raw || plain(raw).length <= width) return [raw]
            return wrapCols.includes(i) ?
                    wrapCell(raw, width)
                :   [cutAtWord(raw, width)]
        })
        const height = Math.max(...cells.map((c) => c.length))
        for (let line = 0; line < height; line++)
            out.push(
                cells
                    .map((lines, i) => {
                        const cell = lines[line] ?? ''
                        return i === cells.length - 1 ?
                                cell
                            :   cell
                                    + ' '.repeat(
                                        Math.max(
                                            0,
                                            (widths[i] ?? 0)
                                                - plain(cell).length,
                                        ),
                                    )
                    })
                    .join('  ')
                    .trimEnd(),
            )
    }
    return out.join('\n')
}

export function wrap(text: string, width = currentWidth): string {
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
        skipped?: string | null
        detector: string
        watcher?: string
        appId: string
    }[],
): string[] {
    const out: string[] = []
    const causes = new Map<string, { checks: Set<string>; apps: Set<string> }>()
    const skips = new Map<string, Set<string>>()
    const noAnswer = new Set<string>()
    for (const run of runs) {
        if (run.skipped) {
            const key = `${run.watcher ?? 'some'} checks skipped|${run.skipped}`
            const apps = skips.get(key) ?? new Set<string>()
            apps.add(run.appId)
            skips.set(key, apps)
            continue
        }
        if (run.ok) continue
        if (run.error?.startsWith(GH_NO_ANSWER)) {
            noAnswer.add(run.appId)
            continue
        }
        const reason = plainReason(run.error ?? null)
        const cause = causes.get(reason) ?? {
            checks: new Set<string>(),
            apps: new Set<string>(),
        }
        cause.checks.add(run.detector)
        cause.apps.add(run.appId)
        causes.set(reason, cause)
    }
    for (const app of noAnswer)
        out.push(
            `${app}: ${GH_NO_ANSWER}: CI and pull request checks skipped`,
        )
    for (const [reason, cause] of causes)
        out.push(
            `${plural(cause.checks.size, 'check')} could not run on ${plural(cause.apps.size, 'app')}: ${reason}`,
        )
    for (const [key, apps] of skips) {
        const [what, why] = key.split('|')
        out.push(`${what} on ${plural(apps.size, 'app')}: ${why}`)
    }
    return out
}
