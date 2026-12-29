import type { Focus, Freedom, PostRoutes } from '../../../src/api/product.ts'
import { on, post } from './api.ts'
import {
    Choice,
    loadHome,
    perApp,
    put,
    putHome,
    reload,
    store,
} from './store.svelte.ts'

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
    const before = store.projects[id]
    const told = await post<`/api/projects/:id/${V}`>(path, body, seconds)
    // Something newer arrived meanwhile, so this answer may undo it.
    if (store.projects[id] !== before) return reload()
    put('projects', id, told)
    await loadHome()
}

export const freedomOf = perApp(
    (id) =>
        new Choice<Freedom | undefined>(
            () => store.projects[id]?.freedom,
            (freedom) => tellProject(id, 'freedom', { freedom: freedom! }),
        ),
)

export const jobOf = perApp(
    (id) =>
        new Choice<Focus | null>(
            () => {
                const project = store.projects[id]
                return project?.pausedAt ? null : (project?.focus ?? null)
            },
            (focus) => tellProject(id, 'start', { focus: focus! }),
        ),
)

export const allowance = new Choice<number>(
    () => store.home?.ai.stopAtPercent ?? 0,
    async (percent) =>
        putHome(await post<'/api/ai/stop'>('/api/ai/stop', { percent })),
)
