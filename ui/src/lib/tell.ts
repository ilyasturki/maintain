import type { PostRoutes, Telling } from '../../../src/api/product.ts'
import { post } from './api.ts'

// An iPad says it is a Mac: the touch points tell them apart.
const apple =
    /iPhone|iPad|iPod/.test(navigator.userAgent)
    || (navigator.userAgent.includes('Macintosh')
        && navigator.maxTouchPoints > 1)

// 'iphone' can be told once the page is on its home screen, and not before.
export function canBeTold(): 'yes' | 'iphone' | 'no' {
    if (!isSecureContext) return 'no'
    if (apple && !matchMedia('(display-mode: standalone)').matches)
        return 'iphone'
    return 'serviceWorker' in navigator && 'PushManager' in window ?
            'yes'
        :   'no'
}

async function subscribed(): Promise<PushSubscription | null> {
    if (canBeTold() !== 'yes') return null
    const worker = await navigator.serviceWorker.getRegistration()
    return (await worker?.pushManager.getSubscription()) ?? null
}

export const endpointHere = async (): Promise<string | null> =>
    (await subscribed())?.endpoint ?? null

export async function tellHere({ key, devices }: Telling): Promise<Telling> {
    if ((await Notification.requestPermission()) !== 'granted')
        throw new Error(
            'Your browser blocks notifications from this page. Allow them in its settings',
        )
    let subscription: PushSubscription
    try {
        await navigator.serviceWorker.register('/sw.js')
        const { pushManager } = await navigator.serviceWorker.ready
        const old = await pushManager.getSubscription()
        // One this computer does not know is dead, or was made for another key.
        if (old && !devices.includes(old.endpoint)) await old.unsubscribe()
        subscription = await pushManager.subscribe({
            userVisibleOnly: true,
            applicationServerKey: key,
        })
    } catch {
        throw new Error('This browser could not turn notifications on')
    }
    return post<'/api/push'>('/api/push', {
        subscription: subscription.toJSON(),
    } as PostRoutes['/api/push']['body'])
}

export async function stopHere(): Promise<Telling | null> {
    const subscription = await subscribed()
    if (!subscription) return null
    await subscription.unsubscribe()
    return post<'/api/push'>('/api/push', { forget: subscription.endpoint })
}
