import { untrack } from 'svelte'
import type {
    Change,
    Home,
    LiveEvent,
    Project,
    ProjectCard,
    RunStory,
    Telling,
} from '../../../src/api/product.ts'
import { Refused, get, on, post } from './api.ts'
import { keepStart } from './kept.ts'

type Kept = {
    projects: Project
    changes: Change
    runs: RunStory
}

class Store {
    home = $state.raw<Home | null>(null)
    projects = $state.raw<Record<string, Project>>({})
    changes = $state.raw<Record<string, Change>>({})
    runs = $state.raw<Record<string, RunStory>>({})
    telling = $state.raw<Telling | null>(null)
    // What could not be found, by its path.
    missing = $state.raw<Record<string, string>>({})
    lost = $state<'service' | 'network' | null>(null)
    answeredAt = $state(Date.now())
    skew = $state(0)
    tick = $state(Date.now())

    get now(): number {
        return this.tick + this.skew
    }

    card(id: string): ProjectCard | null {
        return (
            this.home?.apps.find((app) => app.id === id)
            ?? this.projects[id]
            ?? null
        )
    }

    // False as soon as nobody answers: a page never pretends that work goes on.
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
    keepStart(home.startWith)
}

export function put<K extends keyof Kept>(
    kind: K,
    key: string,
    value: Kept[K],
): void {
    store[kind] = { ...store[kind], [key]: value }
}

const wanted = new Map<string, { load(): Promise<void>; by: number }>()

// Kept fresh until what it returns is called.
function want<K extends keyof Kept>(
    kind: K,
    key: string,
    path: string,
): () => void {
    const load = async (): Promise<void> => {
        try {
            const before = store[kind][key]
            const value = await get<Kept[K]>(path)
            // Something newer arrived meanwhile, so this answer may undo it.
            if (store[kind][key] !== before) return load()
            put(kind, key, value)
        } catch (error) {
            if (!(error instanceof Refused) || error.status !== 404) throw error
            store.missing = { ...store.missing, [key]: error.message }
        }
    }
    const kept = wanted.get(path) ?? { load, by: 0 }
    kept.by++
    wanted.set(path, kept)
    if (kept.by === 1) untrack(() => void load().catch(failed))
    return () => {
        if (--kept.by === 0) wanted.delete(path)
    }
}

export const wantProject = (id: string): (() => void) =>
    want('projects', id, `/api/projects/${on(id)}`)
export const wantChange = (id: string): (() => void) =>
    want('changes', id, `/api/changes/${on(id)}`)
export const runKey = (id: string, run: string): string => `${id}/${run}`
export const wantRun = (id: string, run: string): (() => void) =>
    want('runs', runKey(id, run), `/api/changes/${on(id)}/runs/${on(run)}`)

export const reload = async (): Promise<void> => {
    await Promise.all([
        loadHome(),
        ...[...wanted.values()].map(({ load }) => load()),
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

function heard({ kind }: LiveEvent): void {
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

const same = (a: unknown, b: unknown): boolean =>
    JSON.stringify(a) === JSON.stringify(b)

// A choice among several: the last one made is shown at once and is the one
// saved, whatever became of those before it.
export class Choice<T> {
    private picked = $state.raw<{ value: T } | null>(null)
    error = $state<string | null>(null)
    private readonly real: () => T
    private readonly save: (value: T) => Promise<unknown>
    private readonly refresh: () => Promise<unknown>

    constructor(
        real: () => T,
        save: (value: T) => Promise<unknown>,
        refresh: () => Promise<unknown> = reload,
    ) {
        this.real = real
        this.save = save
        this.refresh = refresh
    }

    get busy(): boolean {
        return this.picked !== null
    }

    get value(): T {
        return this.picked ? this.picked.value : this.real()
    }

    async pick(value: T): Promise<void> {
        const saving = this.busy
        let sent = { value }
        this.picked = sent
        this.error = null
        if (saving) return
        for (;;) {
            const failure = await this.save(sent.value).then(
                () => null,
                (error: Error) => error,
            )
            // Without an answer, it may have been saved all the same.
            if (failure && this.picked === sent)
                await this.refresh().catch(() => {})
            if (this.picked === sent) {
                this.picked = null
                if (failure && !same(this.real(), sent.value))
                    this.error = failure.message
                return
            }
            sent = this.picked
        }
    }
}

// One for each app, so that a sheet closed and opened again finds what is still
// being saved.
export function perApp<T>(
    make: (id: string) => Choice<T>,
): (id: string) => Choice<T> {
    const made = new Map<string, Choice<T>>()
    return (id) => {
        const choice = made.get(id) ?? make(id)
        made.set(id, choice)
        return choice
    }
}

export async function sayYes(
    shown: { changeId: string; made: string | null }[],
    went?: () => void,
): Promise<void> {
    const { done, refused } = await post<'/api/together'>('/api/together', {
        ids: shown.map(({ changeId }) => changeId),
        made: Object.fromEntries(
            shown.map(({ changeId, made }) => [changeId, made]),
        ),
    })
    if (done > 0) went?.()
    await reload()
    if (done === 0 && refused[0])
        throw new Error(`${refused[0].sentence}. Nothing went online`)
}
