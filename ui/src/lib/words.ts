import type {
    Project,
    Ai,
    Change,
    ChangeState,
    Focus,
    Freedom,
    NeedsYou,
    Step,
} from '../../../src/api/product.ts'
import { type Clock, whenOf } from '../../../src/api/when.ts'

const MINUTE = 60_000

const device = new Intl.DateTimeFormat(undefined, {
    hour: 'numeric',
}).resolvedOptions()

// The words are English everywhere; only the hours follow the reader's device.
export const CLOCK: Clock = {
    twelve: device.hourCycle?.startsWith('h1') ?? false,
    zone: device.timeZone,
}
export const { day, moment, at, since } = whenOf(CLOCK)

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

export const stop = (text: string): string =>
    /[.!?…]$/.test(text.trim()) ? text.trim() : `${text.trim()}.`

// The program's own words for a repair or a new thing are the same for all of them.
export const headline = ({ kind, what, says }: Change): string =>
    stop(kind !== 'update' && says.what === stop(what) ? what : says.title)

export const wrongIn = ({ items }: NonNullable<Project['tried']>): string =>
    stop(items.find(({ ok }) => !ok)?.text ?? 'Something did not work')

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
        line: 'Develops what you ask, and suggests ideas for your yes.',
    },
]

export const FREEDOMS: { id: Freedom; name: string; line: string }[] = [
    {
        id: 'ask',
        name: 'Nothing',
        line: 'You say yes to every change.',
    },
    {
        id: 'small',
        name: 'Repairs',
        line: 'It repairs what breaks and keeps it up to date. Payments, personal details and new things still ask you.',
    },
    {
        id: 'everything',
        name: 'Everything',
        line: 'Your customers may see new things before you do. Payments and personal details still ask you.',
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
    ai.engine === 'codex' ? 'ChatGPT' : 'Claude'

export const planName = (ai: Pick<Ai, 'billing' | 'plan'>): string =>
    ai.billing === 'key' ? 'your API key'
    : ai.plan ? `your ${capital(ai.plan)} plan`
    : 'your account'

export const payLine = (ai: Pick<Ai, 'billing' | 'plan'>): string =>
    ai.billing === 'key' ? 'Your API key, paid as you use it.'
    : ai.billing ? `${capital(planName(ai))}, nothing more to pay.`
    : ''

export const hostOf = (url: string): string =>
    URL.canParse(url) ? new URL(url).host : url

export const usd = (amount: number): string =>
    `$${Number.isInteger(amount) ? amount : amount.toFixed(2)}`

export const limitLine = (ai: Ai): string =>
    `For all your apps together, ${engineName(ai)} stops ${
        ai.dailyUsd === null ?
            `once ${ai.stopAtPercent}% of your plan’s week is used`
        :   `for the day at ${usd(ai.dailyUsd)}`
    }.`

export const waitsAs = (need: NeedsYou): string =>
    need.type === 'ready' ?
        need.failure ?
            'Made, but it could not go online'
        :   'Ready for your yes'
    : need.type === 'question' ? 'Has a question for you'
    : need.noticed ? 'Broken, seen on the way'
    : 'It did not work'

export const ENDED: Partial<Record<ChangeState, string>> = {
    undone: 'Undone',
    undoing: 'Being undone',
    refused: 'Set aside',
    tried: 'It did not work',
    failed: 'It did not work',
}
