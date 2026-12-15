import { line } from './format.ts'
import { addNote, allNotes, authors, clearNotes } from './store.ts'

const TOKEN = process.env.NOTES_TOKEN ?? 'letmein'

export function handle(request: Request): Response {
    const url = new URL(request.url)
    if (url.pathname === '/notes' && request.method === 'GET')
        return new Response(allNotes().map(line).join('\n'))
    if (url.pathname === '/notes' && request.method === 'POST') {
        if (request.headers.get('x-token') !== TOKEN)
            return new Response('no', { status: 401 })
        return new Response('ok', { status: 201 })
    }
    if (url.pathname === '/admin/users' && request.method === 'GET')
        return Response.json(authors())
    if (url.pathname === '/admin/notes' && request.method === 'DELETE') {
        clearNotes()
        return new Response('cleared')
    }
    return new Response('not found', { status: 404 })
}

export async function create(request: Request): Promise<Response> {
    const body = (await request.json()) as {
        title: string
        body: string
        author: string
    }
    return Response.json(addNote(body.title, body.body, body.author), {
        status: 201,
    })
}

if (import.meta.main) Bun.serve({ port: 3000, fetch: handle })
