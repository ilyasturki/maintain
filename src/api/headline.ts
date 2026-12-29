import type { Separation } from '../fix/separation.ts'
import type { Ai, Headline, NextItem, StoppedBecause } from './product.ts'
import type { When } from './when.ts'

export type Told = {
    dry: boolean
    running: boolean
    paused: boolean
    reason: StoppedBecause | null
    sentence: string
    // When the AI goes on, null when nobody knows.
    until: string | null
    // What holds some work while other work goes on: a limit of the day, a folder that is gone.
    held: string | null
    next: NextItem | null
    ai: Ai
    engine: string
    spare: string | null
    separation: Separation | null
    startWith: string | null
}

export const capital = (text: string): string =>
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
    if (told.dry)
        return say('Dry run.', 'Nothing will change, whatever you press.')
    if (!told.running)
        return say(
            'Stopped.',
            `Nothing is being done. ${told.startWith ? 'Start it' : 'The person who hosts it can start it again'}, and it goes on where it was.`,
            told.startWith,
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
                :   `What needs an AI waits. ${ended(ai.problem?.sentence ?? `Sign in to ${engine}`)}${told.spare ? ` Or switch to ${told.spare}.` : ''}`,
                ai.problem?.command ?? null,
            )
        case 'limit': {
            const own =
                ai.usedPercent !== null && ai.usedPercent >= ai.stopAtPercent
            const back = told.until
            const soon = back ? '' : ' and goes on as soon as it can'
            return say(
                `${engine} is stopped${back ? ` ${when.until(back, now)}` : ''}.`,
                ai.dailyUsd !== null ?
                    `It reached today’s ${dollars(ai.dailyUsd)} limit for your key${soon}. ${ONLINE}`
                : own ?
                    `${ai.stopAtPercent}% of your plan’s week is used, the most you allow${back ? '' : ': it goes on as soon as it can'}. ${ONLINE}`
                :   `It reached the limit of your account${soon}. ${ONLINE}`,
            )
        }
        case 'spent':
        case 'busy':
            return say('Running.', ended(told.sentence))
        default:
            return say(
                'Running.',
                told.held ? ended(told.held)
                : !next ? null
                : next.at ? `${next.sentence} ${when.at(next.at, now)}.`
                : ended(next.sentence),
            )
    }
}
