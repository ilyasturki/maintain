import type { InboxResponse } from '../../../src/api/types.ts'
import { type HealthCheck, loadHealth, loadInbox } from './api.ts'

export const store = $state<{
    inbox: InboxResponse | null
    health: HealthCheck[] | null
    error: string | null
    tick: number
}>({ inbox: null, health: null, error: null, tick: 0 })

let last = ''

export async function refreshShared(): Promise<void> {
    try {
        const inbox = await loadInbox()
        const text = JSON.stringify(inbox)
        if (text !== last) {
            last = text
            store.inbox = inbox
        }
        store.error = null
    } catch (error) {
        store.error = error instanceof Error ? error.message : String(error)
    }
    try {
        store.health = await loadHealth()
    } catch {
        store.health = null
    }
    store.tick++
}

export function startRefreshing(): () => void {
    void refreshShared()
    const timer = setInterval(() => void refreshShared(), 30_000)
    const onFocus = () => void refreshShared()
    const onVisible = () => {
        if (document.visibilityState === 'visible') void refreshShared()
    }
    addEventListener('focus', onFocus)
    document.addEventListener('visibilitychange', onVisible)
    return () => {
        clearInterval(timer)
        removeEventListener('focus', onFocus)
        document.removeEventListener('visibilitychange', onVisible)
    }
}
