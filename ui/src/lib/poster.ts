// Amber is kept for what waits for the user, so no poster takes a hue near it.
const HUES = [20, 150, 195, 250, 320]
const LIGHTS = [0.93, 0.89, 0.85]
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
    shape: number
    ground: string
    form: string
    deep: string
}

export function posterOf(name: string): Poster {
    const value = hash(name)
    const hue = HUES[value % HUES.length] as number
    const rest = Math.floor(value / HUES.length)
    const light = LIGHTS[Math.floor(rest / SHAPES) % LIGHTS.length] as number
    const tone = (darker: number, chroma: number): string =>
        `oklch(${(light - darker).toFixed(2)} ${chroma} ${hue})`
    return {
        shape: rest % SHAPES,
        ground: tone(0, 0.024),
        form: tone(0.07, 0.034),
        deep: tone(0.14, 0.04),
    }
}
