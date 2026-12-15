import { redact } from '../../core/secrets.ts'

const LINE_PREFIX = /^[^\t\n]*\t[^\t\n]*\t(?:\d{4}-\d\d-\d\dT[\d:.]+Z )?/
const ANSI = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*[A-Za-z]`, 'g')

export function cleanLog(raw: string): string[] {
    return raw
        .replaceAll(ANSI, '')
        .split('\n')
        .map((line) => line.replace(LINE_PREFIX, '').trimEnd())
}

export function tailRedacted(lines: string[], count = 60): string {
    const kept = lines.slice(-count)
    while (kept.length > 0 && kept[kept.length - 1] === '') kept.pop()
    return redact(kept.join('\n'))
}

export function nixHashes(
    lines: string[],
): { specified: string; got: string } | null {
    const text = lines.join('\n')
    const specified = /specified:\s*(sha\d+-[A-Za-z0-9+/=]+)/.exec(text)?.[1]
    const got = /got:\s*(sha\d+-[A-Za-z0-9+/=]+)/.exec(text)?.[1]
    return specified && got ? { specified, got } : null
}
