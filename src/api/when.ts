export type Clock = { twelve: boolean; zone?: string | undefined }

const MINUTE = 60_000
const DAY = 24 * 60 * MINUTE

export type When = {
    hour(iso: string): string
    day(iso: string, now: number): string
    moment(iso: string, now: number): string
    at(iso: string, now: number): string
    until(iso: string, now: number): string
    since(iso: string, now: number): string
}

export function whenOf({ twelve, zone }: Clock): When {
    const format = (options: Intl.DateTimeFormatOptions) =>
        new Intl.DateTimeFormat('en-GB', { ...options, timeZone: zone })
    const hours = format({
        hour: twelve ? 'numeric' : '2-digit',
        minute: '2-digit',
        hourCycle: twelve ? 'h12' : 'h23',
    })
    const weekday = format({ weekday: 'long' })
    const date = format({ day: 'numeric', month: 'short' })
    const parts = format({ year: 'numeric', month: 'numeric', day: 'numeric' })

    const dayNumber = (time: number): number => {
        const [day, month, year] = parts.format(time).split('/').map(Number)
        return Date.UTC(year as number, (month as number) - 1, day) / DAY
    }
    const daysFrom = (iso: string, now: number): number =>
        dayNumber(Date.parse(iso)) - dayNumber(now)

    const hour = (iso: string): string => hours.format(Date.parse(iso))
    const day = (iso: string, now: number): string => {
        const days = daysFrom(iso, now)
        return (
            days === 0 ? 'today'
            : days === -1 ? 'yesterday'
            : days === 1 ? 'tomorrow'
            : Math.abs(days) < 7 ? weekday.format(Date.parse(iso))
            : date.format(Date.parse(iso))
        )
    }
    const short = (iso: string, now: number): string =>
        day(iso, now) === 'today' ? hour(iso) : day(iso, now)
    return {
        hour,
        day,
        moment(iso, now) {
            const days = Math.abs(daysFrom(iso, now))
            return (
                days === 0 ? hour(iso)
                : days < 7 ? `${day(iso, now)} ${hour(iso)}`
                : day(iso, now)
            )
        },
        at(iso, now) {
            if (Date.parse(iso) - now < MINUTE) return 'in a moment'
            const which = day(iso, now)
            return (
                which === 'today' ? `at ${hour(iso)}`
                : which === 'tomorrow' ? `tomorrow at ${hour(iso)}`
                : `on ${which} at ${hour(iso)}`
            )
        },
        until: (iso, now) => `until ${short(iso, now)}`,
        since: (iso, now) => `since ${short(iso, now)}`,
    }
}

export const CLOCK_HEADER = 'x-clock'

export const clockHeader = (clock: Clock): string =>
    `${clock.twelve ? 12 : 24} ${clock.zone ?? ''}`.trim()

export function readClock(header: string | null): Clock {
    const [, hours, zone] =
        /^(12|24)(?: ([\w/+-]{1,64}))?$/.exec(header ?? '') ?? []
    const clock = { twelve: hours === '12', zone }
    try {
        whenOf(clock)
        return clock
    } catch {
        return { ...clock, zone: undefined }
    }
}
