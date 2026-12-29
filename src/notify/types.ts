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
    // How many changes one message stands for.
    members?: number
    // The only way it goes, for a message of the person's own.
    only?: 'push' | 'mail'
    told?: Told
}

// What the person is told, on their phone or by mail.
export type Told = {
    subject: string
    heading: string
    blocks: { title: string | null; lines: string[] }[]
    button: string
    // Within the app, such as `#/changes/x`.
    path: string
    picture: string | null
    // What a notification says, when the subject and the heading are not it.
    push?: string
}

export const PRIORITY_NUMBER: Record<Priority, number> = {
    min: 2,
    default: 3,
    high: 4,
}
