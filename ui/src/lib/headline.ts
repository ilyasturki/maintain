import type { Headline } from '../../../src/api/product.ts'
import { BRAND } from '../../../src/core/brand.ts'
import { capital, moment } from './words.ts'

// The one thing the program cannot say itself: that it no longer answers.
export function outage(
    lost: 'service' | 'network',
    answeredAt: number | null,
    now: number,
    startWith: string | null | undefined,
): Headline {
    const seen =
        answeredAt === null ? '' : (
            `This is what it showed at ${moment(new Date(answeredAt).toISOString(), now)}. `
        )
    const how =
        startWith === undefined ? 'It has to be started again'
        : startWith === null ? 'The person who hosts it can start it again'
        : 'Start it again on its computer'
    return lost === 'network' ?
            {
                head: 'No connection.',
                line: `${seen}This page goes on by itself once you are back online.`,
                command: null,
            }
        :   {
                head: `${capital(BRAND)} no longer answers.`,
                line: `${seen}${how}, and this page goes on by itself.`,
                command: startWith ?? null,
            }
}
