export const confirmation = $state<{
    open: boolean
    title: string
    lines: string[]
    yes: string
}>({ open: false, title: '', lines: [], yes: '' })

let settle: ((value: boolean) => void) | null = null

export function ask(options: {
    title: string
    lines: string[]
    yes: string
}): Promise<boolean> {
    settle?.(false)
    confirmation.title = options.title
    confirmation.lines = options.lines
    confirmation.yes = options.yes
    confirmation.open = true
    return new Promise((resolve) => {
        settle = resolve
    })
}

export function answer(value: boolean): void {
    confirmation.open = false
    const resolve = settle
    settle = null
    resolve?.(value)
}
