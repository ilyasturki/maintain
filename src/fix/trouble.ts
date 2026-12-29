import type { FixEnv } from './env.ts'
import { git } from './git.ts'
import type { Look } from './look.ts'

export type Trouble = { why: string | null; setting: string | null }

const LACKS =
    /not set|not defined|not configured|missing|required|undefined|is empty|KeyError|must be (set|provided|defined)|please (set|provide|define)/i

const NAME = /\b[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+\b/g

export const namesAsked = (output: string): string[] =>
    output
        .split('\n')
        .filter((line) => LACKS.test(line))
        .flatMap((line) => line.match(NAME) ?? [])
        .filter((name) => !name.startsWith('ERR_'))

async function lackingSetting(
    env: FixEnv,
    dir: string,
    asked: readonly string[],
): Promise<string | null> {
    for (const name of asked) {
        // A name the code never reads is an error code or a constant of some library.
        const read = await git(env, dir, ['grep', '--cached', '-qwF', name])
        if (read.code === 0) return name
    }
    return null
}

const WHY: [RegExp, string][] = [
    [
        /SyntaxError|IndentationError|error: (Unexpected|Expected)|Unexpected (token|identifier|end of)/,
        'there is a mistake in its code',
    ],
    [
        /Cannot find (module|package)|MODULE_NOT_FOUND|Could not resolve|ModuleNotFoundError/,
        'a part it needs is missing',
    ],
]

// A look that got no answer from an app still running says nothing: it may be no web app.
export async function troubleOf(
    env: FixEnv,
    dir: string,
    look: Pick<Look, 'opens' | 'crashed' | 'status' | 'output' | 'asked'>,
): Promise<Trouble | null> {
    const failed = look.status === null ? look.crashed : look.status >= 500
    if (look.opens || !failed) return null
    const setting = await lackingSetting(env, dir, look.asked)
    if (setting) return { why: null, setting }
    const why =
        WHY.find(([pattern]) => pattern.test(look.output))?.[1]
        ?? (look.status === null ? null : 'its first page shows an error')
    return { why, setting: null }
}

export const notStarting = ({ why, setting }: Trouble): string =>
    setting ?
        `It cannot start until ${setting} is set, which you can add on the app's page.`
    : why ? `It does not start: ${why}.`
    : 'It does not start.'

export const notOpened = (setting: string | null): string =>
    setting ?
        `It could not be opened to be looked at until ${setting} is set, which you can add on the app's page.`
    :   'It could not be opened to be looked at.'
