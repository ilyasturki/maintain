export type Route =
    | { name: 'inbox' }
    | { name: 'finding'; id: string }
    | { name: 'apps' }
    | { name: 'app'; id: string }
    | { name: 'activity' }

function parse(hash: string): { path: string; query: URLSearchParams } {
    const raw = hash.replace(/^#/, '') || '/'
    const [path = '/', search = ''] = raw.split('?', 2)
    return { path, query: new URLSearchParams(search) }
}

function toRoute(path: string): Route {
    const parts = path.split('/').filter(Boolean).map(decodeURIComponent)
    if (parts[0] === 'f' && parts[1]) return { name: 'finding', id: parts[1] }
    if (parts[0] === 'apps' && parts[1]) return { name: 'app', id: parts[1] }
    if (parts[0] === 'apps') return { name: 'apps' }
    if (parts[0] === 'activity') return { name: 'activity' }
    return { name: 'inbox' }
}

const state = $state({ hash: location.hash })
addEventListener('hashchange', () => {
    state.hash = location.hash
})

export const router = {
    get route(): Route {
        return toRoute(parse(state.hash).path)
    },
    get query(): URLSearchParams {
        return parse(state.hash).query
    },
    get path(): string {
        return parse(state.hash).path
    },
}

export function go(path: string): void {
    location.hash = path
}

export function setQuery(values: Record<string, string | null>): void {
    const { path, query } = parse(location.hash)
    for (const [key, value] of Object.entries(values)) {
        if (value) query.set(key, value)
        else query.delete(key)
    }
    const search = query.toString()
    history.replaceState(null, '', `#${path}${search ? `?${search}` : ''}`)
    state.hash = location.hash
}
