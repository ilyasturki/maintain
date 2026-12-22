import type { Ctx } from './ctx.ts'

// Shorter than any real key, and short enough values would eat ordinary words.
const MIN = 6
const HIDDEN = '***'
const given = new Set<string>()

export function rememberSecret(value: string | null | undefined): void {
    if (value && value.length >= MIN) given.add(value)
}

export function scrub(text: string): string {
    let out = text
    for (const value of given) out = out.replaceAll(value, HIDDEN)
    return out
}

// What a program prints is cleaned here, before anything can read, cut or keep it.
export function scrubbing(ctx: Ctx): Ctx {
    return {
        ...ctx,
        async exec(cmd, args, opts) {
            const onLine = opts?.onLine
            const result = await ctx.exec(
                cmd,
                args,
                onLine ?
                    { ...opts, onLine: (line) => onLine(scrub(line)) }
                :   opts,
            )
            return {
                ...result,
                stdout: scrub(result.stdout),
                stderr: scrub(result.stderr),
            }
        },
        log: (level, message) => ctx.log(level, scrub(message)),
    }
}
