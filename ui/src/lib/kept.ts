// What this tab remembers: a reload finds the same page.
export function recall<T>(key: string, otherwise: T): T {
    try {
        return (JSON.parse(sessionStorage.getItem(key) ?? '') as T) ?? otherwise
    } catch {
        return otherwise
    }
}

export const remember = (key: string, value: unknown): void =>
    sessionStorage.setItem(key, JSON.stringify(value))

const LAST = 'app'
export const lastApp = (): string | null => recall<string | null>(LAST, null)
export const keepApp = (id: string): void => remember(LAST, id)
export const forgetApp = (id: string): void => {
    if (lastApp() === id) sessionStorage.removeItem(LAST)
}
