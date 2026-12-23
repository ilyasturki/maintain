import { tick } from 'svelte'
import { leave, loadChange, loadProject, loadRun } from './store.svelte.ts'

export const START_STEPS = ['ai', 'app', 'job', 'plan'] as const
export type StartStep = (typeof START_STEPS)[number]

export type Route = {
    page: 'home' | 'app' | 'change' | 'run' | 'start'
    id: string
    run: string
    open: string | null
}

export function parse(hash: string): Route {
    const [path = '', query = ''] = hash.replace(/^#\/?/, '').split('?')
    const [head, id = '', part, run = ''] = path
        .split('/')
        .map(decodeURIComponent)
    const open = new URLSearchParams(query).get('open')
    if (head === 'apps' && id) return { page: 'app', id, run: '', open }
    if (head === 'changes' && id && part === 'runs' && run)
        return { page: 'run', id, run, open }
    if (head === 'changes' && id) return { page: 'change', id, run: '', open }
    if (head === 'start')
        return { page: 'start', id: id || 'ai', run: '', open }
    return { page: 'home', id: '', run: '', open }
}

class Router {
    route = $state.raw(parse(location.hash))
    pane = $state<string | null>(null)
}
export const router = new Router()

const still = matchMedia('(prefers-reduced-motion: reduce)')
const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms))

let homeScroll = 0
let turn = 0
let openedHere = false

const fetchFor = (route: Route): Promise<void> =>
    route.page === 'app' ? loadProject(route.id)
    : route.page === 'change' ? loadChange(route.id)
    : route.page === 'run' ? loadRun(route.id, route.run)
    : Promise.resolve(leave())

async function moved(): Promise<void> {
    const from = router.route
    const next = parse(location.hash)
    if (
        from.page === next.page
        && from.id === next.id
        && from.run === next.run
    ) {
        router.route = next
        if (!next.open) openedHere = false
        return
    }
    const mine = ++turn
    openedHere = false
    if (from.page === 'home') homeScroll = scrollY
    const ready = fetchFor(next).catch(() => {})
    await Promise.race([ready, sleep(150)])
    if (mine !== turn) return
    const draw = async (): Promise<void> => {
        router.route = next
        await tick()
        scrollTo(0, next.page === 'home' ? homeScroll : 0)
        const came =
            next.page === 'home' && from.page === 'app' ?
                document.querySelector<HTMLElement>(
                    `[data-app="${CSS.escape(from.id)}"]`,
                )
            :   null
        const target = came ?? document.querySelector<HTMLElement>('h1')
        target?.focus({ preventScroll: true })
    }
    const pair = [from, next]
        .map((route) => route.page)
        .toSorted()
        .join()
    if (pair !== 'app,home' || still.matches || !document.startViewTransition)
        return draw()
    router.pane = from.id || next.id
    await tick()
    try {
        await document.startViewTransition(draw).finished
    } catch {
    } finally {
        if (mine === turn) router.pane = null
    }
}

export function watch(): () => void {
    void fetchFor(router.route).catch(() => {})
    const go = (): void => void moved()
    addEventListener('hashchange', go)
    return () => removeEventListener('hashchange', go)
}

const pathOf = (): string => location.hash.split('?')[0] || '#/'

export function openSheet(name: string): void {
    openedHere = true
    location.hash = `${pathOf()}?open=${name}`
}

export function closeSheet(): void {
    if (!router.route.open) return
    if (openedHere) history.back()
    else location.replace(pathOf())
}

export const go = (hash: string): void => {
    location.hash = hash
}

export const replace = (hash: string): void => location.replace(hash)
