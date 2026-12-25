import type { Proof } from '../core/attempts.ts'
import type { Installed } from './install.ts'
import { type ProofRun, missingIn } from './proof.ts'
import type { Broken } from './rules.ts'

export const START_GATE = 'gate:start'

export type Ending = { failure: string; failureNext?: string }

const say = (failure: string, failureNext?: string): Ending => ({
    failure,
    ...(failureNext ? { failureNext } : {}),
})

const AGAIN = 'Ask it to try again, or say no to it.'
const APART =
    'Ask it to try again, which is done apart and leaves their work where it is, or say no to it.'

export const heldFor = (why: string) => ({
    failure: `It did not go online by itself: ${why}.`,
    failureNext: 'Put it online when you are ready, or say no to it.',
})

export const refusedBefore = (rule: string): string =>
    `an earlier try went against your rule "${rule}", so it waits for your yes`

export const ENDINGS = {
    checks: say('The checks failed after the change, so nothing was changed.'),
    start: say(
        'The app no longer opened after the change, so nothing was changed.',
    ),
    alreadyFailing: say(
        'The checks of your app were already failing before this change, so nothing was changed.',
        'It goes on by itself once those checks are repaired.',
    ),
    install: say(
        'Your app could not be installed on this computer to check the change, so nothing was changed.',
        AGAIN,
    ),
    nothing: say('The AI found nothing to change. Your app is as it was.'),
    paths: say(
        'The change touched files it should leave alone, so nothing was changed.',
        'Ask for something smaller, or say no to it.',
    ),
    size: say(
        'The change was much larger than expected, so nothing was changed.',
        'Ask for something smaller, or say no to it.',
    ),
    tests: say(
        'The change weakened the checks that protect your app, so nothing was changed.',
    ),
    secret: say(
        'The change would have left a password readable, so nothing was changed.',
    ),
    problemLeft: say(
        'The problem was still there after the change, so nothing was changed.',
    ),
    newProblem: say('The change made a new problem, so nothing was changed.'),
    packages: say(
        'The new building blocks did not fit together, so nothing was changed.',
    ),
    noVersion: say(
        'No safe version exists yet without a bigger change, so nothing was changed.',
        'Wait for a new version, or say no to it.',
    ),
    recipe: say('The update did not go through, so nothing was changed.'),
    impossible: say(
        'The AI looked and could not do this safely. Nothing was changed.',
        'Ask for it in another way, or say no to it.',
    ),
    slow: say('It took too long, so it was stopped. Nothing was changed.'),
    ai: say('The AI did not finish the work. Nothing was changed.'),
    signedOut: say(
        'The AI is not signed in on this computer. Nothing was changed.',
        'Sign in to your AI again, then ask it to try again.',
    ),
    allowance: say(
        'It used all it may spend on one change before it worked. Nothing was changed.',
        'Ask for something smaller, or say no to it.',
    ),
    refused: say(
        'The place your app is kept refused the change. Nothing was changed.',
        'Check that this computer may still send changes there, then try again.',
    ),
    unreachable: say(
        'The place your app is kept did not answer, so nothing was changed.',
        'Check your connection, then try again.',
    ),
    notSent: say(
        'The place your app is kept did not answer, so it did not go online.',
        'Check your connection, then put it online again.',
    ),
    ownClash: say(
        'Your own latest work and the changes saved earlier touch the same lines, so nothing was changed.',
        'Bring the saved changes into your own copy first, then ask it to try again.',
    ),
    movedClash: say('Your app changed at the same place since.'),
    movedBreaks: say(
        'Your app changed since, and the checks fail with both together.',
    ),
    already: say('Your app already had this change.'),
    partlyAlready: say(
        'Your app already had part of this change, and the rest is no longer needed.',
    ),
    stillChecking: say(
        'The checks that run online are still running, so it did not go online yet.',
        'Put it online again in a while, or say no to it.',
    ),
    onlineChecksStay: say(
        'The checks that run online keep failing with this change, so it did not go online.',
        'Ask it to try again, or say no to it.',
    ),
    keepsMoving: say(
        'Your app keeps changing at the same place, so this did not go online. Nothing was changed.',
        'Ask it to try again once you have finished there, or say no to it.',
    ),
    changedByOthers: say(
        'Someone else changed what was prepared, so it did not go online yet.',
        'Put it online again to check it with their work, or say no to it.',
    ),
    looksDifferent: say(
        'Your app changed since this was made, and with it the page does not show what it did. It is not online yet.',
        'Look at it again, then put it online or say no to it.',
    ),
    othersAdded: say(
        'Someone added to this since it was made, so it was checked again with their work and is not online yet.',
        'Look at it again, then put it online or say no to it.',
    ),
    othersBroke: say(
        'Someone else changed what was prepared and its checks now fail, so it did not go online.',
        APART,
    ),
    othersMore: say(
        'Someone else added more to what was prepared than may go online with it, so it did not go online.',
        APART,
    ),
    othersSecret: say(
        'Someone else added what looks like a password to what was prepared, so it did not go online.',
        APART,
    ),
    othersUnchecked: say(
        'Someone else added to what was prepared, and it could not be checked again with their work, so it did not go online.',
        APART,
    ),
    needsApproval: say(
        'The place your app is kept wants someone to approve it first, so it did not go online.',
        'Approve it there, then put it online again.',
    ),
    updateUnsafe: say(
        'This update is no longer safe to put online, so nothing was changed.',
        'Say no to it to clear it away.',
    ),
    clashingUpdate: say(
        'This update clashes with what your app has now, so it did not go online.',
        'Say no to it to clear it away.',
    ),
    alreadyRed: say(
        'The checks that run online already fail on your app, so they cannot tell whether this change is fine.',
        'Put it online again to go ahead anyway, or say no to it.',
    ),
    updateGone: say(
        'This update is not offered any more, so there is nothing to put online.',
        'Say no to it to clear it away.',
    ),
    undoClash: say(
        'Later changes touch the same place, so this one cannot be undone alone. Your app is as it was.',
        'Undo the later changes first, or ask for the opposite change.',
    ),
    undoBreaks: say(
        'Later changes need this one: the checks fail without it, so it was not undone.',
        'Undo the later changes first, or ask for the opposite change.',
    ),
    undoGone: say(
        'Your app does not have this change any more, so there is nothing to undo.',
        'Nothing to do.',
    ),
    older: say(
        'It would have put a building block back to an older version, so nothing was changed.',
        'Ask it to try again, or say no to it.',
    ),
    rulesUnread: say(
        'Your rules could not be read against this change just now, so it did not go online.',
        'Put it online again in a while, or say no to it.',
    ),
    rulesUnjudged: say(
        'Your rules could not be read against this change, so nothing was changed.',
        'Try again, or say no to it.',
    ),
    settings: say(
        'The settings file of your app cannot be read, so it did not go online.',
        'Correct its .maintain.toml, or say no to it.',
    ),
    gone: say(
        'The main version of your app is no longer where it is kept online, so nothing was changed.',
        'Put it back there, then try again.',
    ),
    stuck: say('Something went wrong on the way. Your app was not changed.'),
} satisfies Record<string, Ending>

export type EndingName = keyof typeof ENDINGS

export const missingProgram = (name: string): Ending =>
    say(
        `Your app needs a program called "${name}" that is not on this computer. Nothing was changed.`,
        `Install "${name}" here, then ask it to try again.`,
    )

const GATE_ENDINGS: Record<string, EndingName> = {
    'gate:paths': 'paths',
    'gate:size': 'size',
    'gate:tests-kept': 'tests',
    'gate:test-integrity': 'tests',
    'gate:older': 'older',
    'gate:no-secret': 'secret',
    'gate:proof': 'checks',
    'gate:start': 'start',
    'gate:detector-clean': 'problemLeft',
    'gate:bug': 'problemLeft',
    'gate:no-new-findings': 'newProblem',
    'gate:lockfile': 'packages',
    'gate:install': 'install',
}

export const brokenEnding = ({
    rule,
    how,
}: Pick<Broken, 'rule'> & Partial<Broken>): Ending =>
    say(
        `The change went against your rule "${rule}", so nothing was changed.${how ? ` ${how}` : ''}`,
        'Change the rule, or say no to it.',
    )

const ADDED_ENDINGS: Record<string, EndingName> = {
    'gate:paths': 'othersMore',
    'gate:size': 'othersMore',
    'gate:tests-kept': 'othersMore',
    'gate:no-secret': 'othersSecret',
    'gate:older': 'older',
}

// Why what someone added to a prepared change keeps it from going online.
export function addedEnding(proofs: readonly Proof[]): Ending {
    const red = proofs.filter(
        ({ name, ok, level }) =>
            name.startsWith('gate:') && !ok && level !== 'not-run',
    )
    if (red.length === 0) return ENDINGS.othersUnchecked
    const name = red.map((proof) => ADDED_ENDINGS[proof.name]).find(Boolean)
    return ENDINGS[name ?? 'othersBroke']
}

export function endingOf(red: readonly Proof[]): Ending {
    const name = red.map((proof) => GATE_ENDINGS[proof.name]).find(Boolean)
    return ENDINGS[name ?? 'stuck']
}

export function baselineEnding(
    baseline: ProofRun,
    install: Installed | null,
): Ending {
    if (install?.missing) return missingProgram(install.missing)
    const missing = missingIn(baseline.output)
    if (missing) return missingProgram(missing)
    return install?.ok === false ? ENDINGS.install : ENDINGS.alreadyFailing
}

export function agentEnding(error: string | null): Ending {
    if (/did not finish within/.test(error ?? '')) return ENDINGS.slow
    if (/budget/i.test(error ?? '')) return ENDINGS.allowance
    if (/log(ged)? ?in|sign(ed)? ?in|authenticat/i.test(error ?? ''))
        return ENDINGS.signedOut
    return ENDINGS.ai
}
