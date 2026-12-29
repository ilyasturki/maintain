import { type Finding, mergeStillLive } from '../core/finding.ts'
import { laneOf } from '../core/focus.ts'
import type { Db } from '../core/db.ts'
import { writtenSays } from '../core/says.ts'
import { redact } from '../core/secrets.ts'
import type { ChangeState } from '../core/types.ts'
import { isBigJump } from '../fix/verdict.ts'
import { ended } from './headline.ts'
import { SAME } from './pictures.ts'
import type { ChangeSummary, Says } from './product.ts'
import { isPlain, linksIn } from './sentences.ts'

type Made = {
    // The try that made what is shown, null when none did.
    attempt: number | null
    // What the pictures of before and after show.
    told: string | null
    // The two pictures are not alike.
    differs: boolean
    // Something seen on it asks for a second look.
    doubted: boolean
}

const MOST = { title: 90, body: 220, what: 220, ifNo: 180 }

const SAME_LOOK = 'It looks the same.'
const LIKE_BEFORE = 'It should look the same.'
const UNLIKE = 'Something on your page looks different.'

// Words of the trade that `isPlain` lets through.
const TRADE =
    /\b(api|endpoint|database|server|back-?end|front-?end|dependenc\w+|packages?|deploy\w*|refactor\w*|schema|config\w*|cache|library|framework|middleware|json|sql|html|css|https?|url|bug)\b|@/i

const SAYS_DONE =
    /\b(can now|now (can|has|have|works?|shows?)|(is|are) (now )?(online|live|fixed|repaired|added|published)|(has|have|was|were) (been )?(fixed|added|repaired|published|changed)|already|i(’|')ve|(i|we)((’|')ve| have)?( now| also| just)* (added|fixed|repaired|changed|made|built|updated|removed|moved|published)|(i|we)((’|')ve| have)( now| also| just)* put)\b/i

const SAYS_DONE_TOO =
    /(?<!\b(make|makes|let|lets|get|gets|help|helps|so that|so it)\b[^.!?,;:]{0,60})\bworks? again\b|\b(est|sont) (maintenant |désormais |de nouveau )?(en ligne|réparée?s?|corrigée?s?|ajoutée?s?|publiée?s?)(?!\p{L})|\b(fonctionne|marche)(nt)? (à|de) nouveau\b/iu

const SAYS_TO_COME = /\b(will|would|once|not yet|waits?|if you)\b|(’|')ll\b/i

export const saysDone = (text: string): boolean =>
    SAYS_DONE.test(text)
    || (SAYS_DONE_TOO.test(text) && !SAYS_TO_COME.test(text))

const sentences = (text: string): number => text.split(/(?<=[.!?])\s+/).length

function checked(
    said: string | undefined,
    most: number,
    state: ChangeState,
): string | null {
    const text = said?.replace(/\s+/g, ' ').trim()
    return (
            text
                && text.length <= most
                && sentences(text) <= 2
                && isPlain(text)
                && !TRADE.test(text)
                && linksIn(text).length === 0
                && redact(text) === text
                && !(state === 'online' ?
                    SAYS_TO_COME.test(text)
                :   saysDone(text))
        ) ?
            ended(text)
        :   null
}

const WRITTEN_FOR = new Set<ChangeState>(['ready', 'going-online', 'online'])

const TO_DECIDE = new Set<ChangeState>([
    'planned',
    'working',
    'question',
    'ready',
])

type Frame = {
    state: ChangeState
    kind: ChangeSummary['kind']
    live: boolean
    big: boolean
    told: string | null
    differs: boolean
}

function titleOf({ state, kind, live, big, told, differs }: Frame): string {
    if (state === 'undone' || state === 'refused')
        return 'Your app does not have this change.'
    if (state === 'undoing') return 'This change is being taken back.'
    if (state === 'failed' || state === 'tried')
        return live ? 'This change is still online.' : 'Your app is as it was.'
    if (kind === 'update') {
        if (differs) return UNLIKE
        if (told === SAME) return SAME_LOOK
        if (big) return 'Something may look or work differently.'
        return state === 'online' ? 'Your app is up to date.' : LIKE_BEFORE
    }
    if (kind === 'repair')
        return state === 'online' ?
                'Something that went wrong in your app is repaired.'
            :   'Something that goes wrong in your app gets repaired.'
    return state === 'online' ?
            'Your app has something new.'
        :   'Your app gets something new.'
}

function bodyOf(
    finding: Finding,
    summary: ChangeSummary,
    title: string,
): string {
    if (title === UNLIKE)
        return 'An update of ready-made parts changed it: compare the two pictures to see where.'
    if (title !== SAME_LOOK && title !== LIKE_BEFORE) return ended(summary.why)
    return laneOf(finding) === 'security' ?
            'It closes a known security hole.'
        :   'It keeps the ready-made parts of your app up to date, so it does not fall behind on fixes.'
}

function ifNoOf(finding: Finding, summary: ChangeSummary): string {
    if (!TO_DECIDE.has(summary.state)) return ''
    if (laneOf(finding) === 'security') return 'The security hole stays open.'
    if (summary.kind === 'update')
        return 'Your app works as it does now, and falls further behind.'
    return summary.kind === 'repair' ?
            'What goes wrong stays as it is.'
        :   'Your app stays as it is.'
}

export function saysAbout(
    db: Db,
    finding: Finding,
    summary: ChangeSummary,
    { attempt, told, differs, doubted }: Made,
): Says {
    const { state, kind } = summary
    const frame = {
        state,
        kind,
        live: mergeStillLive(db, finding),
        big: isBigJump(finding),
        told: doubted ? null : told,
        differs,
    }
    const title = titleOf(frame)
    const plain: Says = {
        title,
        body: bodyOf(finding, summary, title),
        advice:
            (
                state === 'ready'
                && attempt !== null
                && !doubted
                && title === SAME_LOOK
            ) ?
                'yes'
            :   null,
        what: ended(summary.what),
        ifNo: ifNoOf(finding, summary),
    }
    const written =
        attempt !== null && WRITTEN_FOR.has(state) ?
            writtenSays(db, finding.id, attempt)
        :   null
    if (!written) return plain
    const field = (name: keyof typeof MOST): string | null =>
        checked(written[name], MOST[name], state)
    const [head, body, what] = [field('title'), field('body'), field('what')]
    const ifNo = plain.ifNo && field('ifNo')
    // A title that is only too long leaves the rest as it was written.
    const long = !head && checked(written.title, Infinity, state) !== null
    if ((!head && !long) || !body || !what || ifNo === null) return plain
    // The AI wrote before the pictures were compared.
    if (title === UNLIKE) return { ...plain, what }
    return {
        title: title === SAME_LOOK ? title : (head ?? title),
        body,
        advice:
            (
                state === 'ready'
                && !doubted
                && (written.advice === 'yes' || written.advice === 'no')
            ) ?
                written.advice
            :   null,
        what,
        ifNo,
    }
}
