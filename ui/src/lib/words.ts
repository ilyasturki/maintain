import type {
    Ai,
    ChangeState,
    Focus,
    Freedom,
    NeedsYou,
    Step,
} from '../../../src/api/product.ts'

const MINUTE = 60_000
const DAY = 24 * 60 * MINUTE

// The words are English everywhere; only 12 or 24 hours follow the reader's device.
const { hourCycle } = new Intl.DateTimeFormat(undefined, {
    hour: 'numeric',
}).resolvedOptions()
const format = (options: Intl.DateTimeFormatOptions) =>
    new Intl.DateTimeFormat('en-GB', options)
const HOUR = format({
    hour: hourCycle?.startsWith('h1') ? 'numeric' : '2-digit',
    minute: '2-digit',
    hourCycle,
})
const WEEKDAY = format({ weekday: 'long' })
const DATE = format({ day: 'numeric', month: 'short' })

const midnight = (time: number): number => new Date(time).setHours(0, 0, 0, 0)
const daysFrom = (time: number, now: number): number =>
    Math.round((midnight(time) - midnight(now)) / DAY)

export const hour = (iso: string): string => HOUR.format(Date.parse(iso))

export function day(iso: string, now: number): string {
    const time = Date.parse(iso)
    const days = daysFrom(time, now)
    return (
        days === 0 ? 'today'
        : days === -1 ? 'yesterday'
        : days === 1 ? 'tomorrow'
        : Math.abs(days) < 7 ? WEEKDAY.format(time)
        : DATE.format(time)
    )
}

export function moment(iso: string, now: number): string {
    const days = Math.abs(daysFrom(Date.parse(iso), now))
    return (
        days === 0 ? hour(iso)
        : days < 7 ? `${day(iso, now)} ${hour(iso)}`
        : day(iso, now)
    )
}

export function at(iso: string, now: number): string {
    if (Date.parse(iso) - now < MINUTE) return 'in a moment'
    const which = day(iso, now)
    return (
        which === 'today' ? `at ${hour(iso)}`
        : which === 'tomorrow' ? `tomorrow at ${hour(iso)}`
        : `on ${which} at ${hour(iso)}`
    )
}

export const until = (iso: string, now: number): string =>
    `until ${day(iso, now) === 'today' ? hour(iso) : day(iso, now)}`

export const since = (iso: string, now: number): string =>
    `since ${day(iso, now) === 'today' ? hour(iso) : day(iso, now)}`

export function lasting(iso: string, now: number): string {
    const minutes = Math.max(0, Math.floor((now - Date.parse(iso)) / MINUTE))
    if (minutes < 1) return 'just started'
    if (minutes < 60) return `${minutes} min`
    const hours = Math.floor(minutes / 60)
    return minutes % 60 && hours < 10 ?
            `${hours} h ${minutes % 60} min`
        :   `${hours} h`
}

export const capital = (text: string): string =>
    text.charAt(0).toUpperCase() + text.slice(1)

export const small = (text: string): string =>
    /^[A-Z][a-z' ]/.test(text) ?
        text.charAt(0).toLowerCase() + text.slice(1)
    :   text

export const stop = (text: string): string =>
    /[.!?…]$/.test(text.trim()) ? text.trim() : `${text.trim()}.`

const NUMBERS = [
    'Nothing',
    'One',
    'Two',
    'Three',
    'Four',
    'Five',
    'Six',
    'Seven',
    'Eight',
    'Nine',
    'Ten',
]

export const needing = (n: number): string =>
    n === 0 ? 'Nothing needs you.'
    : n === 1 ? 'One thing needs you.'
    : `${NUMBERS[n] ?? n} things need you.`

export const count = (n: number, one: string, many = `${one}s`): string =>
    `${n} ${n === 1 ? one : many}`

export const JOBS: { id: Focus; name: string; line: string }[] = [
    {
        id: 'maintain',
        name: 'Maintain',
        line: 'Keeps it up to date and repairs what breaks.',
    },
    {
        id: 'fix',
        name: 'Fix',
        line: 'Looks for bugs and repairs them. Nothing new.',
    },
    {
        id: 'build',
        name: 'Build',
        line: 'Develops what you ask. Its ideas wait for your yes.',
    },
]

export const FREEDOMS: { id: Freedom; name: string; line: string }[] = [
    {
        id: 'ask',
        name: 'Ask me first',
        line: 'Everything waits for your yes.',
    },
    {
        id: 'small',
        name: 'Small things alone',
        line: 'Proven updates and repairs go online. Something new asks.',
    },
    {
        id: 'everything',
        name: 'Everything alone',
        line: 'New features go online too, without asking you, always proven first.',
    },
]

export const STEPS: { id: Step; name: string }[] = [
    { id: 'understanding', name: 'Understanding what to change' },
    { id: 'changing', name: 'Making the change' },
    { id: 'checking', name: 'Checking that it works' },
    { id: 'waiting', name: 'Your yes' },
    { id: 'online', name: 'Online' },
]

export const engineName = (ai: Pick<Ai, 'engine'>): string =>
    ai.engine === 'codex' ? 'Codex' : 'Claude'

export const planName = (ai: Pick<Ai, 'billing' | 'plan'>): string =>
    ai.billing === 'key' ? 'your API key'
    : ai.plan ? `your ${capital(ai.plan)} plan`
    : 'your account'

export const usd = (amount: number): string =>
    `$${Number.isInteger(amount) ? amount : amount.toFixed(2)}`

export const limitLine = (ai: Ai): string =>
    ai.dailyUsd === null ?
        `stops by itself at ${ai.stopAtPercent}% of your week`
    :   `stops for the day at ${usd(ai.dailyUsd)}`

export const callLine = (needs: NeedsYou[]): string =>
    needs.length > 1 ? `${needs.length} things need you`
    : needs[0]?.type === 'question' ? 'Has a question for you'
    : needs[0]?.type === 'ready' ? 'A change is ready for you'
    : needs[0]?.type === 'idea' ? 'Has an idea for you'
    : 'Something did not work'

export const ENDED: Partial<Record<ChangeState, string>> = {
    undone: 'Undone',
    undoing: 'Being undone',
    tried: 'It did not work',
    failed: 'It did not work',
}
