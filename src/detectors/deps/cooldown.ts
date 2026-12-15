const DAY_MS = 86_400_000

export function ageInDays(releasedAt: string, now: Date): number {
    const released = Date.parse(releasedAt)
    return Math.max(0, Math.floor((now.getTime() - released) / DAY_MS))
}

export function isCooledDown(
    releasedAt: string | null,
    now: Date,
    minReleaseAgeDays: number,
): boolean {
    if (releasedAt === null) return true
    return ageInDays(releasedAt, now) >= minReleaseAgeDays
}

export function waitingNote(releasedAt: string, now: Date): string {
    return `waiting, released ${ageInDays(releasedAt, now)} days ago`
}
