export const START_STEPS = ['ai', 'app', 'job', 'plan'] as const

export type Route = {
    page: 'home' | 'app' | 'change' | 'run' | 'start'
    id: string
    run: string
    // The sheet that is up.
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
}
export const router = new Router()

// Whether Back leads to the same page with its sheet down.
let openedHere = false

export function watch(): () => void {
    const moved = (): void => {
        router.route = parse(location.hash)
        if (!router.route.open) openedHere = false
    }
    addEventListener('hashchange', moved)
    return () => removeEventListener('hashchange', moved)
}

const pathOf = (): string => location.hash.split('?')[0] || '#/'

export function openSheet(name: string): void {
    const to = `${pathOf()}?open=${encodeURIComponent(name)}`
    // One sheet leads to the next in place, so that Back always lowers it.
    if (router.route.open) return location.replace(to)
    openedHere = true
    location.hash = to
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
