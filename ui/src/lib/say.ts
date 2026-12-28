import type { Said } from '../../../src/api/product.ts'
import { get, on, post } from './api.ts'
import { loadHome, put } from './store.svelte.ts'

const THINKING = 120

export const sayTo = (
    project: string,
    text: string,
    about?: string,
): Promise<Said> =>
    post<'/api/projects/:id/say'>(
        `/api/projects/${on(project)}/say`,
        { text, about },
        THINKING,
    )

export async function begin(
    project: string,
    sent: { token: string } | { text: string },
): Promise<string> {
    const path = `/api/projects/${on(project)}` as const
    const made =
        'token' in sent ?
            await post<'/api/projects/:id/say/start'>(`${path}/say/start`, sent)
        :   await post<'/api/projects/:id/ask'>(`${path}/ask`, sent)
    put('projects', project, await get(path))
    await loadHome()
    return made.id
}
