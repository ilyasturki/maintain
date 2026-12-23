import type { Proof } from '../core/attempts.ts'

// What there is to see of a page: its words, and how many pictures, buttons and fields it has.
export type Sight = { text: string; parts: number }

export type Sighted = {
    status: number | null
    opens: boolean
    served: Sight
    // As a browser shows it, with the errors its scripts raised; null when none did.
    shown: (Sight & { errors: string[] }) | null
}

const SHOWS_ERROR =
    /\b[A-Z]\w*(?:Error|Exception)\b(?=:|\s+at\b)|Internal Server Error|Cannot (?:GET|read propert)|Traceback \(most recent|client-side exception|Unhandled (?:Runtime|Rejection|Exception)|Fatal error|(?:is not defined|is not a function)\b|Failed to compile|(?:Cannot find|Can't resolve) (?:module|package)|(?:404|Page) not found|Something went wrong/i

const lengthOf = ({ text }: Sight): number => text.replace(/\s+/g, '').length

const wordsOf = ({ text }: Sight): Set<string> =>
    new Set(text.toLowerCase().match(/[\p{L}\p{N}]+/gu))

function lostWords(before: Sight, after: Sight): boolean {
    const [had, has] = [wordsOf(before), wordsOf(after)]
    return [...had].filter((word) => has.has(word)).length * 2 < had.size
}

// Under it, a few letters more or less say nothing.
const ENOUGH = 20

// In a sentence, what makes the page after the change less than the one before; no word of the app is in it.
export function unlike(
    was: Sighted | null,
    now: Sighted,
    page: string,
): string | null {
    const before = was?.opens ? was : null
    if (before && (before.status ?? 0) < 400 && (now.status ?? 0) >= 400)
        return `${page} now asks for a login, which it did not before.`
    const inBrowser = now.shown !== null && (!before || before.shown !== null)
    const old = before && (inBrowser ? before.shown : before.served)
    const seen = (inBrowser ? now.shown : null) ?? now.served
    const size = lengthOf(seen)
    if (!old) {
        if (size === 0 && seen.parts === 0)
            return `${page} opens, but it is blank.`
        if (SHOWS_ERROR.test(seen.text)) return `${page} shows an error.`
    } else {
        const had = lengthOf(old)
        if (
            SHOWS_ERROR.test(seen.text)
            && !SHOWS_ERROR.test(old.text)
            && lostWords(old, seen)
        )
            return `${page} now shows an error in place of what was there.`
        if (
            had + old.parts > 0
            && size <= had / 10
            && seen.parts <= old.parts / 10
        )
            return `${page} had something on it before, and is now blank or nearly.`
        if (had >= ENOUGH && size < had / 2)
            return `${page} lost most of its text.`
    }
    const known = new Set((inBrowser && before?.shown?.errors) || [])
    if (inBrowser && now.shown?.errors.some((error) => !known.has(error)))
        return `Something in ${page.charAt(0).toLowerCase()}${page.slice(1)} fails as it opens${before ? ', which did not happen before' : ''}.`
    return null
}

export const LOOK = 'start:look'

const lookIn = (proofs: readonly Proof[]): Proof | undefined =>
    proofs.findLast(({ name }) => name === LOOK)

// Why the owner looks first, when the page is not as it was or was not seen.
export function doubtIn(
    proofs: readonly Proof[],
    needsSeen: boolean,
): string | null {
    const look = lookIn(proofs)
    if (!look || (look.ok && !(needsSeen && look.level === 'not-run')))
        return null
    return look.detail
}

// What the same change shows on a newer version of the app, when that is worse than what was agreed to.
export function newDoubt(
    agreed: readonly Proof[],
    again: readonly Proof[],
): string | null {
    const before = lookIn(agreed)
    if (before && !before.ok) return null
    return doubtIn(again, before !== undefined && before.level !== 'not-run')
}
