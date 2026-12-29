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

const START = 'start-with'
// Undefined until a page was read here: hosted or not is not known.
export const startWith = (): string | null | undefined =>
    recall<{ command: string | null } | null>(START, null)?.command
export const keepStart = (command: string | null): void =>
    remember(START, { command })

const BACK = 'back'
// Where the person was before leaving for GitHub, which leads back to the home page.
export const comeBack = {
    keep: (): void => remember(BACK, location.hash),
    take(): string | null {
        const hash = recall<string | null>(BACK, null)
        sessionStorage.removeItem(BACK)
        return hash
    },
}
