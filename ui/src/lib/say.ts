import { Refused, get, on, post } from './api.ts'
import type { Reply } from './contract.ts'
import { loadHome, put } from './store.svelte.ts'

const THINKING = 120

async function tell<T>(path: string, body: object): Promise<T> {
    const told: unknown = await post(
        path as '/api/work',
        body as never,
        THINKING,
    )
    return told as T
}

// Until the API answers in words, what was typed is repeated as it is.
export async function sayTo(
    project: string,
    text: string,
    about?: string,
): Promise<Reply> {
    try {
        return await tell<Reply>(`/api/projects/${on(project)}/say`, {
            text,
            about,
        })
    } catch (error) {
        if (!(error instanceof Refused) || error.status !== 404) throw error
        return { kind: 'repeat', text: `“${text}”`, token: '' }
    }
}

// The change that was started, when the answer names it.
export async function begin(
    project: string,
    text: string,
    token: string,
): Promise<string | null> {
    const path = `/api/projects/${on(project)}` as const
    const made =
        token ?
            await tell<{ id?: string }>(`${path}/say/start`, { token })
        :   await post<'/api/projects/:id/ask'>(`${path}/ask`, { text })
    put('projects', project, await get(path))
    await loadHome()
    return made.id ?? null
}
