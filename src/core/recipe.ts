export type Recipe = {
    writes?: { path: string; content: string }[]
    commands: string[][]
    allowedPaths: string[]
    network?: boolean
    // One set of commands per package, for when the combined ones fail.
    each?: string[][][]
}
