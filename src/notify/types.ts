export type Priority = 'min' | 'default' | 'high'

export type Item = {
    appId: string
    findingId: string | null
    text: string
    link: string | null
}

export type Message = {
    kind: 'immediate' | 'digest' | 'heartbeat'
    title: string
    body: string
    link: string | null
    priority: Priority
    sections: Record<string, Item[]>
}

export const PRIORITY_NUMBER: Record<Priority, number> = {
    min: 2,
    default: 3,
    high: 4,
}
