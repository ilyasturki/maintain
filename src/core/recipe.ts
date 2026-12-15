export type Recipe = {
    writes?: { path: string; content: string }[]
    commands: string[][]
    allowedPaths: string[]
    network?: boolean
}
