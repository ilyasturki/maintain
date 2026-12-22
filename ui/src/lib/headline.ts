import type { Home } from '../../../src/api/product.ts'
import { BRAND } from '../../../src/core/brand.ts'
import {
    at,
    capital,
    day,
    engineName,
    moment,
    stop,
    until,
    usd,
} from './words.ts'

export type Headline = {
    head: string
    line: string | null
    command: string | null
    resume: boolean
}

const START = `${BRAND} start`
const NAME = BRAND.charAt(0).toUpperCase() + BRAND.slice(1)

export function outage(
    lost: 'service' | 'network',
    answeredAt: number | null,
    now: number,
): Headline {
    const seen =
        answeredAt === null ? '' : (
            `This is what it showed at ${moment(new Date(answeredAt).toISOString(), now)}. `
        )
    return lost === 'network' ?
            {
                head: 'No connection.',
                line: `${seen}This page goes on by itself once you are back online.`,
                command: null,
                resume: false,
            }
        :   {
                head: `${NAME} no longer answers.`,
                line: `${seen}Start it again on its computer, and this page goes on by itself.`,
                command: START,
                resume: false,
            }
}

const say = (head: string, line: string | null): Headline => ({
    head,
    line,
    command: null,
    resume: false,
})

export function headline(home: Home, now: number): Headline {
    const { status, ai } = home
    const engine = engineName(ai)
    if (!status.running)
        return {
            ...say(
                'Stopped.',
                'Nothing is being done. Start it, and it goes on where it was.',
            ),
            command: START,
        }
    if (status.paused)
        return {
            ...say('Paused by you.', 'Your apps stay online.'),
            resume: true,
        }
    switch (status.stoppedBecause) {
        case 'paused':
            return say('Paused by you.', 'Open an app to give it its job back.')
        case 'blocked': {
            const why = capital(status.sentence.replace(/^.*?: /, ''))
            const [, told, command] = /^(.*:) (--.+|sudo .+)$/.exec(why) ?? []
            return told && command ?
                    { ...say('No change can be made yet.', told), command }
                :   say('No change can be made yet.', stop(why))
        }
        case 'no-ai':
            return {
                ...say(
                    `${engine} is not connected.`,
                    ai.problem?.command ?
                        'What needs an AI waits. Run this in a terminal:'
                    :   'What needs an AI waits.',
                ),
                command: ai.problem?.command ?? null,
            }
        case 'limit': {
            const own =
                ai.usedPercent !== null && ai.usedPercent >= ai.stopAtPercent
            const back = status.next?.at ?? ai.resetsAt
            return say(
                `${engine} is stopped${back ? ` ${until(back, now)}` : ''}.`,
                ai.dailyUsd !== null ?
                    `It reached today’s ${usd(ai.dailyUsd)} limit for your key. Your apps stay online.`
                : own ?
                    `It used the ${ai.stopAtPercent}% of your week you allow. Your apps stay online.`
                :   'It reached the limit of your account. Your apps stay online.',
            )
        }
        case 'spent':
        case 'busy':
            return say('Running.', stop(status.sentence))
        default: {
            const { next } = status
            if (!next) return say('Running.', null)
            const app = home.apps.find(({ id }) => id === next.projectId)
            return say(
                'Running.',
                next.at && app ?
                    `Next, ${app.name} ${at(next.at, now)}.`
                :   stop(next.sentence),
            )
        }
    }
}

export const visit = (iso: string, now: number): string => {
    const which = day(iso, now)
    return `Done since ${which === 'today' ? moment(iso, now) : which}`
}
