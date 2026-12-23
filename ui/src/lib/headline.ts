import type { Headline } from '../../../src/api/product.ts'
import { BRAND } from '../../../src/core/brand.ts'
import { capital, day, moment } from './words.ts'

// The one thing the program cannot say itself: that it no longer answers.
export function outage(
    lost: 'service' | 'network',
    answeredAt: number | null,
    now: number,
    startWith = `${BRAND} start`,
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
            }
        :   {
                head: `${capital(BRAND)} no longer answers.`,
                line: `${seen}Start it again on its computer, and this page goes on by itself.`,
                command: startWith,
            }
}

export const visit = (iso: string, now: number): string => {
    const which = day(iso, now)
    return `What was done since ${which === 'today' ? moment(iso, now) : which}`
}
