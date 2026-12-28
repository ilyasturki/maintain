import type { PostRoutes } from '../../../src/api/product.ts'
import { on, post } from './api.ts'
import { loadHome, put, reload } from './store.svelte.ts'

type ChangePost = Extract<keyof PostRoutes, `/api/changes/${string}`>
type Verb = ChangePost extends `/api/changes/:id/${infer V}` ? V : never
type ProjectPost = Extract<keyof PostRoutes, `/api/projects/:id/${string}`>
type Asking = ProjectPost extends `/api/projects/:id/${infer V}` ? V : never

export async function tellChange<V extends Verb>(
    id: string,
    verb: V,
    body: PostRoutes[`/api/changes/:id/${V}`]['body'],
    // Before the page learns what became of it.
    went?: () => void,
): Promise<void> {
    const path = `/api/changes/${on(id)}/${verb}` as never
    const told = await post<`/api/changes/:id/${V}`>(path, body)
    went?.()
    put('changes', id, told)
    await reload()
}

type OnProject = Exclude<Asking, 'ask' | 'say' | 'say/start' | 'remove'>

export async function tellProject<V extends OnProject>(
    id: string,
    verb: V,
    body: PostRoutes[`/api/projects/:id/${V}`]['body'],
    seconds?: number,
): Promise<void> {
    const path = `/api/projects/${on(id)}/${verb}` as never
    const told = await post<`/api/projects/:id/${V}`>(path, body, seconds)
    put('projects', id, told)
    await loadHome()
}
