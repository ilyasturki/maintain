export type Note = { id: number; title: string; body: string; author: string }

const notes: Note[] = []

export function allNotes(): Note[] {
    return notes
}

export function addNote(title: string, body: string, author: string): Note {
    const note = { id: notes.length + 1, title: titleCase(title), body, author }
    notes.push(note)
    return note
}

export function clearNotes(): void {
    notes.length = 0
}

export function authors(): string[] {
    return [...new Set(notes.map((note) => note.author))]
}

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
