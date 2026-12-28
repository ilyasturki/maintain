import type { Proof } from '../core/attempts.ts'

// What there is to see of a page: its words, and how many pictures, buttons and fields it has.
export type Sight = { text: string; parts: number }

// Letters of the text the eye should see, and of those the ones a person cannot read.
export type Read = {
    letters: number
    unread: number
    // Letters by a number standing for their words: those read, and those drawn nearly transparent.
    readable?: Record<string, number>
    faint?: Record<string, number>
}
export type Reading = {
    light: Read
    // null when the page has no dark mode, or when it was missed.
    dark: Read | null
    darkMissed?: boolean
}

export type Sighted = {
    status: number | null
    opens: boolean
    served: Sight
    // As a browser shows it, with the errors its scripts raised and the files of its own it did not find; null when none did.
    shown:
        | (Sight & {
              errors: string[]
              missing: string[]
              // null when it could not be measured.
              read?: Reading | null
          })
        | null
    // The browser showed its own error page instead.
    refused?: boolean
    // Where it redirects, when what is there cannot be reached from here.
    sentTo?: string
}

// The closed sandbox reaches no sign-in of another site: a page that only sends there is not broken.
const SIGN_IN =
    /^https:\/\/(?!localhost|[\d.]+[:/]|\[)[^?#]*(oauth|auth|log-?in|sign-?in|sso|accounts)/i

const SHOWS_ERROR =
    /\b[A-Z]\w*(?:Error|Exception)\b(?=:|\s+at\b)|Internal Server Error|Cannot (?:GET|read propert)|Traceback \(most recent|client-side exception|Unhandled (?:Runtime|Rejection|Exception)|Fatal error|(?:is not defined|is not a function)\b|Failed to compile|(?:Cannot find|Can't resolve) (?:module|package)|(?:404|Page) not found|Something went wrong/i
const BARE_ERROR = /\bError:/
const showsError = ({ text }: Sight): boolean =>
    SHOWS_ERROR.test(text) || BARE_ERROR.test(text)

const lengthOf = ({ text }: Sight): number => text.replace(/\s+/g, '').length

const wordsOf = ({ text }: Sight): Set<string> =>
    new Set(text.toLowerCase().match(/[\p{L}\p{N}]+/gu))

function lostWords(before: Sight, after: Sight): boolean {
    const [had, has] = [wordsOf(before), wordsOf(after)]
    return [...had].filter((word) => has.has(word)).length * 2 < had.size
}

// Under it, a few letters more or less say nothing.
const ENOUGH = 20

// A build names the same file anew each time; a word or a step's number in a name is no such mark.
const HASH =
    /[-.](?:(?=\w*(?:\d|[a-z_][A-Z]))\w{8,}|(?=[\w-]*[a-z\d_][A-Z])[\w-]{8})(?=\.\w+(?!\S*\/))/g
const unhashed = (text: string): string => text.replace(HASH, '')

export function lostFiles(was: Sighted | null, now: Sighted): string[] {
    if (!now.shown || (was?.opens && !was.shown)) return []
    const known = new Set(was?.opens ? was.shown?.missing.map(unhashed) : [])
    return now.shown.missing
        .filter((path) => !known.has(unhashed(path)))
        .toSorted()
}

const NOT_FOUND = 'not found in the app'

function toldLost(lost: readonly string[]): string | null {
    if (lost.length === 0) return null
    const name = lost[0]?.split('/').pop() ?? ''
    const file = /^[\w@.-]{1,60}$/.test(name) ? name : 'one of its files'
    const more =
        lost.length === 1 ? ''
        : lost.length === 2 ? ' and another file'
        : ` and ${lost.length - 1} other files`
    return `asks for ${file}${more}, ${NOT_FOUND}`
}

// A word or a button's label.
const WORD = 4

const DARK_MODE = ' in dark mode'

export const inDarkMode = (sentence: string): boolean =>
    sentence.includes(`${DARK_MODE}.`)

// Letters that could be read before and are nearly transparent now.
const faded = (old: Read, now: Read): number =>
    Object.entries(now.faint ?? {}).reduce((sum, [words, letters]) => {
        const gone = (old.readable?.[words] ?? 0) - (now.readable?.[words] ?? 0)
        return sum + Math.max(0, Math.min(letters, gone))
    }, 0)

// What can no longer be read, or with nothing to compare with, what mostly cannot.
function unreadable(
    was: Reading | null | undefined,
    now: Reading,
    page: string,
    before: boolean,
): string | null {
    const text = `text on ${page.charAt(0).toLowerCase()}${page.slice(1)}`
    for (const [side, mode] of [
        [now.light, ''],
        [now.dark, DARK_MODE],
    ] as const) {
        if (!side) continue
        const old =
            !mode ? was?.light
            : was?.darkMissed ? null
            : (was?.dark ?? was?.light)
        const isAlone = !before || was === null || was?.darkMissed
        if (!old && isAlone) {
            if (side.unread >= WORD && side.unread * 2 > side.letters)
                return `Most of the ${text} cannot be read${mode}.`
        } else if (
            old
            && Math.max(0, side.unread - old.unread) + faded(old, side) >= WORD
        )
            return `Some of the ${text} can no longer be read${mode}.`
    }
    return null
}

// In a sentence, what makes the page after the change less than the one before; the name of a lost file is all it holds of the app.
export function unlike(
    was: Sighted | null,
    now: Sighted,
    page: string,
    wentFlat = false,
): string | null {
    const seen = unlikeToSee(was, now, page, wentFlat)
    const lost = toldLost(lostFiles(was, now))
    if (!lost) return seen
    return seen ? `${seen} It ${lost}.` : `${page} ${lost}.`
}

function unlikeToSee(
    was: Sighted | null,
    now: Sighted,
    page: string,
    wentFlat: boolean,
): string | null {
    const before = was?.opens ? was : null
    // A page the change adds has nothing to be compared with: not opening is the fault.
    if (!before && now.refused && !SIGN_IN.test(now.sentTo ?? ''))
        return `${page} does not open in a browser.`
    if (before && (before.status ?? 0) < 400 && (now.status ?? 0) >= 400)
        return `${page} now asks for a login, which it did not before.`
    if (before?.shown && now.refused)
        return `${page} no longer opens in a browser.`
    const inBrowser = now.shown !== null && (!before || before.shown !== null)
    const old = before && (inBrowser ? before.shown : before.served)
    const seen = (inBrowser ? now.shown : null) ?? now.served
    const size = lengthOf(seen)
    if (!old) {
        if (size === 0 && seen.parts === 0)
            return `${page} opens, but it is blank.`
        if (showsError(seen)) return `${page} shows an error.`
    } else {
        const had = lengthOf(old)
        if (showsError(seen) && !showsError(old) && lostWords(old, seen))
            return `${page} now shows an error in place of what was there.`
        if (
            wentFlat
            || (had + old.parts > 0
                && size <= had / 10
                && seen.parts <= old.parts / 10)
        )
            return `${page} had something on it before, and is now blank or nearly.`
        if (had >= ENOUGH && size < had / 2)
            return `${page} lost most of its text.`
    }
    const read = inBrowser ? now.shown?.read : null
    const lost =
        read && unreadable(before?.shown?.read, read, page, before !== null)
    const known = new Set((inBrowser && before?.shown?.errors) || [])
    const fails =
        inBrowser && now.shown?.errors.some((error) => !known.has(error)) ?
            `Something in ${page.charAt(0).toLowerCase()}${page.slice(1)} fails as it opens${before ? ', which did not happen before' : ''}.`
        :   null
    return [lost, fails].filter(Boolean).join(' ') || null
}

export const LOOK = 'start:look'

export const UNSEEN = 'What its page shows could not be seen.'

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

const sentencesOf = (detail: string): string[] =>
    unhashed(detail).split(/(?<=\.) (?=[A-Z])/)

// What the same change shows on a newer version of the app, when that is worse than what was agreed to.
export function newDoubt(
    agreed: readonly Proof[],
    again: readonly Proof[],
): string | null {
    const before = lookIn(agreed)
    const wasSeen = before !== undefined && before.level !== 'not-run'
    if (wasSeen && !lookIn(again)) return UNSEEN
    const doubt = doubtIn(again, wasSeen)
    if (!before || before.ok || doubt === null) return doubt
    const accepted = new Set(sentencesOf(before.detail))
    const known = before.lost && new Set(before.lost.map(unhashed))
    const lost = lookIn(again)?.lost
    const isAccepted = (said: string): boolean =>
        known && lost && said.endsWith(`${NOT_FOUND}.`) ?
            lost.every((path) => known.has(unhashed(path)))
        :   accepted.has(said)
    return sentencesOf(doubt).every(isAccepted) ? null : doubt
}
