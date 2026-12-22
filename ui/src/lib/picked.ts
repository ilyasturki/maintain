import type { Focus } from '../../../src/api/product.ts'

export type Picked = {
    path: string
    address: string
    project: string
    name: string
    url: string
    focus: Focus | null
}

const KEPT = 'start'

export const NOTHING: Picked = {
    path: '',
    address: '',
    project: '',
    name: '',
    url: '',
    focus: null,
}

export function kept(): Picked {
    try {
        const saved = JSON.parse(sessionStorage.getItem(KEPT) ?? '') as Picked
        if (typeof saved.path === 'string') return { ...NOTHING, ...saved }
    } catch {}
    return NOTHING
}

export const keep = (picked: Picked): void =>
    sessionStorage.setItem(KEPT, JSON.stringify(picked))
export const forget = (): void => sessionStorage.removeItem(KEPT)
