import type {
    Ai,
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
        line: 'Develops what you ask, and suggests ideas for your yes.',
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
        line: 'New features go online too.',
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

export const payLine = (ai: Pick<Ai, 'billing' | 'plan'>): string =>
    ai.billing === 'key' ? 'Your API key, paid as you use it.'
    : ai.billing ? `${capital(planName(ai))}, nothing more to pay.`
    : ''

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

export const callLine = (needs: NeedsYou[]): string =>
    needs.length > 1 ? `${needs.length} things need you`
    : needs[0]?.type === 'question' ? 'Has a question for you'
    : needs[0]?.type === 'ready' ? 'A change is ready for you'
    : needs[0]?.noticed ? 'Saw something broken'
    : 'Something did not work'

export const ENDED: Partial<Record<ChangeState, string>> = {
    undone: 'Undone',
    undoing: 'Being undone',
    refused: 'Set aside',
    tried: 'It did not work',
    failed: 'It did not work',
}
