export const toast = $state<{
    message: string
    undo: (() => void | Promise<void>) | null
    open: boolean
}>({ message: '', undo: null, open: false })

let timer: ReturnType<typeof setTimeout> | undefined

export function showToast(
    message: string,
    undo: (() => void | Promise<void>) | null = null,
): void {
    toast.message = message
    toast.undo = undo
    toast.open = true
    clearTimeout(timer)
    timer = setTimeout(() => (toast.open = false), 6000)
}

export function hideToast(): void {
    clearTimeout(timer)
    toast.open = false
}
