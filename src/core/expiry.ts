import { UsageError } from './errors.ts'

const UNIT_MS = {
    m: 60_000,
    h: 3_600_000,
    d: 86_400_000,
    w: 7 * 86_400_000,
} as const

export function expiryFrom(text: string | undefined, now: Date): string | null {
    if (text === undefined || text === 'forever') return null
    const match = /^(\d+)([mhdw])$/.exec(text)
    if (!match || Number(match[1]) < 1)
        throw new UsageError(
            '--for must be a duration like 12h, 90d or 4w, or "forever"',
        )
    const until = new Date(
        now.getTime()
            + Number(match[1]) * UNIT_MS[match[2] as keyof typeof UNIT_MS],
    )
    if (Number.isNaN(until.getTime()))
        throw new UsageError('--for is too far in the future')
    return until.toISOString()
}
