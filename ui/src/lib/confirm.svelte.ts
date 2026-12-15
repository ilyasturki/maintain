export const confirmation = $state<{
    open: boolean
    title: string
    lines: string[]
    yes: string
}>({ open: false, title: '', lines: [], yes: '' })

let settle: ((value: boolean) => void) | null = null
let opener: HTMLElement | null = null

export function ask(options: {
    title: string
    lines: string[]
    yes: string
}): Promise<boolean> {
    settle?.(false)
    if (document.activeElement instanceof HTMLElement)
        opener = document.activeElement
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
    if (opener?.isConnected) opener.focus()
    opener = null
    const resolve = settle
    settle = null
    resolve?.(value)
}
