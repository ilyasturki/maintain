import type { Separation } from '../fix/separation.ts'
import { BRAND } from '../core/brand.ts'
import type { Ai, Headline, NextItem, StoppedBecause } from './product.ts'
import type { When } from './when.ts'

export type Told = {
    running: boolean
    paused: boolean
    reason: StoppedBecause | null
    sentence: string
    next: NextItem | null
    nextApp: string | null
    ai: Ai
    engine: string
    spare: string | null
    separation: Separation | null
}

const capital = (text: string): string =>
    text.charAt(0).toUpperCase() + text.slice(1)

export const ended = (text: string): string =>
    /[.!?…]$/.test(text.trim()) ? text.trim() : `${text.trim()}.`

const say = (
    head: string,
    line: string | null,
    command: string | null = null,
): Headline => ({ head, line, command })

const dollars = (amount: number): string =>
    `$${Number.isInteger(amount) ? amount : amount.toFixed(2)}`

const ONLINE = 'Your apps stay online.'

export function headlineOf(told: Told, when: When, now: number): Headline {
    const { ai, engine, next } = told
    if (!told.running)
        return say(
            'Stopped.',
            'Nothing is being done. Start it, and it goes on where it was.',
            `${BRAND} start`,
        )
    if (told.paused) return say('Paused by you.', ONLINE)
    switch (told.reason) {
        case 'paused':
            return say('Paused by you.', 'Open an app to give it its job back.')
        case 'blocked': {
            const why = capital(told.separation?.now ?? '')
            const [, first, command] = /^(.*:) (--.+|sudo .+)$/.exec(why) ?? []
            return say(
                'No change can be made yet.',
                first ?? ended(why),
                command ?? null,
            )
        }
        case 'no-ai':
            return say(
                `${engine} is not connected.`,
                ai.problem?.command ?
                    `What needs an AI waits. ${told.spare ? `Switch to ${told.spare}, or run` : 'Run'} this in a terminal:`
                :   `What needs an AI waits. ${ended(ai.problem?.sentence ?? `Sign in to ${engine}`)}`,
                ai.problem?.command ?? null,
            )
        case 'limit': {
            const own =
                ai.usedPercent !== null && ai.usedPercent >= ai.stopAtPercent
            const back = next?.at ?? ai.resetsAt
            return say(
                `${engine} is stopped${back ? ` ${when.until(back, now)}` : ''}.`,
                ai.dailyUsd !== null ?
                    `It reached today’s ${dollars(ai.dailyUsd)} limit for your key. ${ONLINE}`
                : own ?
                    `It used the ${ai.stopAtPercent}% of your week you allow. ${ONLINE}`
                :   `It reached the limit of your account. ${ONLINE}`,
            )
        }
        case 'spent':
        case 'busy':
            return say('Running.', ended(told.sentence))
        default:
            return say(
                'Running.',
                !next ? null
                : next.at && told.nextApp ?
                    `Next, ${told.nextApp} ${when.at(next.at, now)}.`
                :   ended(next.sentence),
            )
    }
}
