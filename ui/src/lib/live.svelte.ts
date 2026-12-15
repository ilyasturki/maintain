import { store } from './store.svelte.ts'

export type Live<T> = {
    readonly data: T | null
    readonly error: string | null
    reload(): Promise<void>
}

export function live<T>(
    load: () => Promise<T>,
    key: () => string = () => '',
): Live<T> {
    const state = $state<{ data: T | null; error: string | null; key: string }>(
        {
            data: null,
            error: null,
            key: '',
        },
    )
    let serial = 0
    let seen = ''

    async function run(current: string): Promise<void> {
        const mine = ++serial
        try {
            const data = await load()
            if (mine !== serial) return
            const text = JSON.stringify(data)
            if (current !== state.key || text !== seen) {
                seen = text
                state.data = data
            }
            state.key = current
            state.error = null
        } catch (error) {
            if (mine !== serial) return
            state.error = error instanceof Error ? error.message : String(error)
        }
    }

    $effect(() => {
        void store.tick
        const current = key()
        if (current !== state.key) {
            state.data = null
            seen = ''
        }
        void run(current)
        return () => {
            serial++
        }
    })

    return {
        get data() {
            return state.data
        },
        get error() {
            return state.error
        },
        reload: () => run(key()),
    }
}
