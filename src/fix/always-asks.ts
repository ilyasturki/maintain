import type { Finding } from '../core/finding.ts'
import type { Added, Diff } from './gates.ts'
import { isLockfile } from './paths.ts'

const PAYMENTS =
    /\b(pay|pays|paid|paying|payments?|payouts?|paypal|stripe|checkout|billing|invoices?|refunds?|prices?|pricing|iban|cvc|cvv|(credit|debit|bank) cards?|card number)\b/
const PERSONAL =
    /\b(e ?mails?|passwords?|phones?|telephone|surname|(first|last|full) ?names?|birth(day|date)?s?|date of birth|(home|postal|street|shipping|delivery) address(es)?|postcode|zip ?code|passport|ssn|social security|personal (data|details|information)|gdpr)\b/

// The word here is the one of git, not of a shop.
const GIT = /\b(actions\/|git )checkout\b/g

// The word here is a small screen or a call, not somebody's number.
const SCREEN =
    /\biphones?\b|\b(on|by) (a |the |your )?phones?\b|\bphones? (screens?|layout|width|size)\b|\bphone:(?=[a-z\d-])|\bphone:\s*\d+(px|r?em)|[=!]==? ?["']phone["']/gi

const words = (text: string): string =>
    text
        .replace(GIT, '')
        .replace(SCREEN, '')
        .replace(/([a-z\d])([A-Z])/g, '$1 $2')
        .replace(/[^\p{L}\p{N}]+/gu, ' ')
        .toLowerCase()

// Why a change waits for a yes whatever may go online alone, or null.
export function alwaysAsks(
    { title }: Pick<Finding, 'title'>,
    paths: readonly string[] = [],
    lines: readonly Added[] = [],
): string | null {
    const own = lines.filter(({ path }) => !isLockfile(path))
    const text = words([title, ...paths, ...own.map((l) => l.text)].join('\n'))
    const touched = [
        ...(PAYMENTS.test(text) ? ['payments'] : []),
        ...(PERSONAL.test(text) ? ['personal details'] : []),
    ].join(' and ')
    return touched ?
            `it touches ${touched}, which always wait for your yes`
        :   null
}

export const asksFor = (
    finding: Pick<Finding, 'title'>,
    { changes, addedLines, removedLines }: Diff,
): string | null =>
    alwaysAsks(
        finding,
        changes.map(({ path }) => path),
        [...addedLines, ...removedLines],
    )
