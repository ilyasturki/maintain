import type { Note } from './store.ts'

export function titleCase(text: string): string {
    return text
        .trim()
        .split(/\s+/)
        .map(
            (word) =>
                word.charAt(0).toUpperCase() + word.slice(1).toLowerCase(),
        )
        .join(' ')
}

export function line(note: Note): string {
    return `#${note.id} ${titleCase(note.title)} by ${note.author}`
}
