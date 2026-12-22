// Amber is kept for what waits for the user, so no poster takes a hue near it.
const HUES = [15, 135, 160, 188, 212, 236, 258, 288, 318, 348]
export const SHAPES = 7

function hash(text: string): number {
    let value = 2166136261
    for (const char of text)
        value = Math.imul(value ^ (char.codePointAt(0) ?? 0), 16777619)
    value ^= value >>> 15
    value = Math.imul(value, 2246822507)
    return (value ^ (value >>> 13)) >>> 0
}

export type Poster = {
    letters: string
    shape: number
    ground: string
    form: string
    deep: string
    ink: string
}

export function posterOf(name: string): Poster {
    const value = hash(name)
    const hue = HUES[value % HUES.length] as number
    const words = name.match(/[\p{L}\p{N}]+/gu) ?? ['?']
    const letters =
        words.length > 1 ?
            words
                .slice(0, 2)
                .map((word) => Array.from(word)[0])
                .join('')
        :   Array.from(words[0] as string)
                .slice(0, 2)
                .join('')
    return {
        letters:
            letters.charAt(0).toUpperCase()
            + (words.length > 1 ?
                letters.slice(1).toUpperCase()
            :   letters.slice(1).toLowerCase()),
        shape: Math.floor(value / HUES.length) % SHAPES,
        ground: `oklch(0.66 0.115 ${hue})`,
        form: `oklch(0.8 0.1 ${(hue + 24) % 360})`,
        deep: `oklch(0.48 0.1 ${(hue + 345) % 360})`,
        ink: `oklch(0.985 0.012 ${hue})`,
    }
}
