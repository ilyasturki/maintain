import type { Recipe } from '../core/recipe.ts'

const names = (word: string, name: string): boolean =>
    word === name
    || (word.startsWith(name)
        && /^(?:@|[=<>~!]=|[<>^~])/.test(word.slice(name.length)))

export const commandsName = (
    commands: readonly string[][],
    among: readonly string[],
): string[] =>
    among.filter((name) =>
        commands.some((argv) =>
            argv.slice(2).some((word) => names(word, name)),
        ),
    )

// The same recipe with some packages left where they are; null when nothing is left to move.
export function without(
    recipe: Recipe,
    all: readonly string[],
    held: readonly string[],
): Recipe | null {
    const kept = all.filter((name) => !held.includes(name))
    const commands = recipe.commands.flatMap((argv) => {
        if (commandsName([argv], held).length === 0) return [argv]
        const left = argv.filter(
            (word, at) => at < 2 || !held.some((name) => names(word, name)),
        )
        return commandsName([left], kept).length > 0 ? [left] : []
    })
    if (commandsName(commands, kept).length === 0) return null
    const { each, ...rest } = recipe
    const alone = each?.filter((one) => commandsName(one, held).length === 0)
    return {
        ...rest,
        commands,
        ...(alone && alone.length > 1 ? { each: alone } : {}),
    }
}
