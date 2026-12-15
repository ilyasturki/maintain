import { expect, test } from 'bun:test'
import { handle } from '../src/server.ts'
import { addNote, clearNotes } from '../src/store.ts'

test('lists notes one per line', async () => {
    clearNotes()
    addNote('shopping list', 'milk', 'ana')
    const response = handle(new Request('http://x/notes'))
    expect(await response.text()).toBe('#1 Shopping List by ana')
})

test('adding a note needs the token', () => {
    const response = handle(new Request('http://x/notes', { method: 'POST' }))
    expect(response.status).toBe(401)
})
