import { untrack } from 'svelte'
import type {
    Change,
    Home,
    LiveEvent,
    NeedsYou,
    Project,
    ProjectCard,
    RunStory,
} from '../../../src/api/product.ts'
import { Refused, get, on, post } from './api.ts'

type Said = { sentence: string; changeId: string | null }

class Store {
    home = $state.raw<Home | null>(null)
    project = $state.raw<Project | null>(null)
    change = $state.raw<Change | null>(null)
    run = $state.raw<RunStory | null>(null)
    missing = $state<string | null>(null)
    lost = $state<'service' | 'network' | null>(null)
    answeredAt = $state(Date.now())
    said = $state<Record<string, Said>>({})
    skew = $state(0)
    tick = $state(Date.now())

    get now(): number {
        return this.tick + this.skew
    }

    card(id: string): ProjectCard | null {
        return (
            this.home?.apps.find((app) => app.id === id)
            ?? (this.project?.id === id ? this.project : null)
            ?? null
        )
    }

    needs(id: string): NeedsYou[] {
        return (
            this.home?.needsYou.filter(
                (need) => need.projectId === id && need.same.length === 0,
            ) ?? []
        )
    }

    // False as soon as nobody answers: a window never pretends that work goes on.
    get alive(): boolean {
        return this.lost === null && this.home?.status.running === true
    }
}

export const store = new Store()

let asked = 0
export async function loadHome(): Promise<void> {
    const mine = ++asked
    const home = await get<Home>('/api/home')
    if (mine !== asked) return
    putHome(home)
}

export function putHome(home: Home): void {
    asked++
    store.home = home
    store.tick = Date.now()
    store.skew = Date.parse(home.now) - Date.now()
    store.answeredAt = Date.now()
    store.lost = null
}

async function load<T>(path: string, put: (value: T) => void): Promise<void> {
    try {
        put(await get<T>(path))
        store.missing = null
        store.lost = null
    } catch (error) {
        if (error instanceof Refused && error.status === 404)
            store.missing = error.message
        else throw error
    }
}

let wanted: { path: string; put(value: never): void } | null = null

export function loadProject(id: string): Promise<void> {
    const path = `/api/projects/${on(id)}`
    const put = (project: Project): void => {
        if (wanted?.path === path) store.project = project
    }
    wanted = { path, put }
    return load(path, put)
}

export function loadChange(id: string): Promise<void> {
    const path = `/api/changes/${on(id)}`
    const put = (change: Change): void => {
        if (wanted?.path === path) store.change = change
    }
    wanted = { path, put }
    return load(path, put)
}

export function loadRun(id: string, run: string): Promise<void> {
    const path = `/api/changes/${on(id)}/runs/${on(run)}`
    const put = (story: RunStory): void => {
        if (wanted?.path === path) store.run = story
    }
    wanted = { path, put }
    return load(path, put)
}

export function leave(): void {
    wanted = null
    store.missing = null
}

export const reload = async (): Promise<void> => {
    await Promise.all([
        loadHome(),
        wanted ?
            load(wanted.path, wanted.put as (value: unknown) => void)
        :   null,
    ])
}

let soon: ReturnType<typeof setTimeout> | undefined
const reloadSoon = (): void => {
    clearTimeout(soon)
    soon = setTimeout(() => void reload().catch(failed), 150)
}

let retry: ReturnType<typeof setTimeout> | undefined
let source: EventSource | null = null

function failed(error?: unknown): void {
    if (error instanceof Refused) return
    store.lost = navigator.onLine ? 'service' : 'network'
    clearTimeout(retry)
    retry = setTimeout(() => void check(), 3000)
}

async function check(): Promise<void> {
    try {
        await reload()
        if (source?.readyState === EventSource.CLOSED) listen()
    } catch (error) {
        failed(error)
    }
}

function heard({ kind, projectId, changeId, sentence }: LiveEvent): void {
    if (projectId && !['state', 'done'].includes(kind))
        store.said[projectId] = { sentence, changeId }
    if (!['say', 'tool', 'command'].includes(kind)) reloadSoon()
}

function listen(): void {
    source?.close()
    source = new EventSource('/api/live')
    source.addEventListener('message', (event) =>
        heard(JSON.parse(event.data as string) as LiveEvent),
    )
    source.addEventListener('error', () => void check())
}

export function follow(): () => void {
    void check()
    listen()
    const clock = setInterval(() => {
        if (store.lost) return
        store.tick = Date.now()
        if (document.visibilityState === 'visible') reloadSoon()
    }, 30_000)
    const back = (): void => {
        if (document.visibilityState === 'visible') void check()
    }
    document.addEventListener('visibilitychange', back)
    addEventListener('online', back)
    addEventListener('offline', back)
    return () => {
        source?.close()
        clearInterval(clock)
        clearTimeout(retry)
        document.removeEventListener('visibilitychange', back)
        removeEventListener('online', back)
        removeEventListener('offline', back)
    }
}

export const saidOf = (id: string, changeId: string | null): string | null => {
    const said = store.said[id]
    return said && said.changeId === changeId ? said.sentence : null
}

export class Action {
    busy = $state(false)
    error = $state<string | null>(null)

    async run(work: () => Promise<unknown>): Promise<boolean> {
        if (untrack(() => this.busy)) return false
        this.busy = true
        this.error = null
        try {
            await work()
            return true
        } catch (error) {
            this.error = error instanceof Error ? error.message : String(error)
            return false
        } finally {
            this.busy = false
        }
    }
}

export async function sayYes(
    shown: { changeId: string; made: string | null }[],
): Promise<void> {
    const { done, refused } = await post<'/api/together'>('/api/together', {
        ids: shown.map(({ changeId }) => changeId),
        made: Object.fromEntries(
            shown.map(({ changeId, made }) => [changeId, made]),
        ),
    })
    await reload()
    if (done === 0 && refused[0])
        throw new Error(`${refused[0].sentence}. Nothing went online`)
}
