<script lang="ts">
    import type {
        FoundApp,
        Home,
        Repositories,
        Setup,
    } from '../../../src/api/product.ts'
    import { get, post } from '../lib/api.ts'
    import { go } from '../lib/router.svelte.ts'
    import { Action, loadHome } from '../lib/store.svelte.ts'
    import type { Picked } from '../lib/picked.ts'
    import { day, stop } from '../lib/words.ts'
    import Command from './Command.svelte'

    let { picked = $bindable(), home }: { picked: Picked; home: Home } =
        $props()

    type Item = Pick<Picked, 'path' | 'address' | 'name' | 'url'> & {
        inside: string
        touched: string | null
    }

    const FEW = 6
    const COPY_SECONDS = 15 * 60
    const LOOK_SECONDS = 120

    let source = $state<'here' | 'github'>(picked.address ? 'github' : 'here')
    let found = $state.raw<FoundApp[] | null>(null)
    let hub = $state.raw<Repositories | null>(null)
    let filter = $state('')
    let all = $state(false)
    let other = $state('')
    const search = new Action()
    const listing = new Action()
    const adding = new Action()

    const taken = (projectId: string | null): boolean =>
        home.apps.some((app) => app.id === projectId && app.focus !== null)
    const parent = (path: string): string => path.split('/').at(-2) ?? ''
    let items = $derived.by((): Item[] | null =>
        source === 'here' ?
            (found
                ?.filter((app) => !taken(app.projectId))
                .map((app) => ({
                    path: app.path,
                    address: '',
                    name: app.name,
                    url: '',
                    inside: parent(app.path),
                    touched: app.lastTouchedAt,
                })) ?? null)
        :   (hub?.repositories
                .filter((app) => !taken(app.projectId))
                .map((app) => ({
                    path: '',
                    address: app.address,
                    name: app.name,
                    url: app.url ?? '',
                    inside: parent(app.address),
                    touched: app.pushedAt,
                })) ?? null),
    )
    let matching = $derived(
        (items ?? []).filter((app) =>
            app.name.toLowerCase().includes(filter.trim().toLowerCase()),
        ),
    )
    let listed = $derived(all || filter ? matching : matching.slice(0, FEW))
    const twice = (app: Item): boolean =>
        (items ?? []).filter(({ name }) => name === app.name).length > 1
    let chosen = $derived(
        source === 'github' ?
            picked.address !== ''
        :   picked.address === '' && picked.path !== '',
    )

    $effect(() => {
        void search.run(async () => {
            found = (await get<Setup>('/api/setup')).apps
        })
    })
    $effect(() => {
        if (source !== 'github' || hub?.connected) return
        const read = () =>
            listing.run(async () => {
                hub = await get<Repositories>('/api/repositories', LOOK_SECONDS)
            })
        void read()
        const timer = setInterval(read, 5000)
        return () => clearInterval(timer)
    })

    function show(which: 'here' | 'github'): void {
        source = which
        filter = ''
        all = false
    }

    async function add(address: string, url: string): Promise<void> {
        const { id, name, ...project } = await post<'/api/projects/add'>(
            '/api/projects/add',
            { address, ...(url.trim() ? { url: url.trim() } : {}) },
            COPY_SECONDS,
        )
        picked = {
            ...picked,
            path: '',
            address,
            project: id,
            name,
            url: project.url ?? '',
        }
        await loadHome()
        go('#/start/job')
    }

    const choose = (): void => {
        if (picked.address)
            void adding.run(() => add(picked.address, picked.url))
        else go('#/start/job')
    }

    function useOther(event: SubmitEvent): void {
        event.preventDefault()
        const given = other.trim()
        if (!given) return
        void adding.run(async () => {
            if (!given.startsWith('/')) return add(given, '')
            const path = given.replace(/(?<=.)\/+$/, '')
            const query = new URLSearchParams({ dir: path })
            const { apps } = await get<Setup>(`/api/setup?${query}`)
            if (!apps.some((app) => app.path === path)) {
                query.set('path', path)
                await get<Setup>(`/api/setup?${query}`, LOOK_SECONDS)
            }
            picked = {
                ...picked,
                path,
                address: '',
                project: '',
                name: path.split('/').at(-1) ?? path,
                url: '',
            }
            go('#/start/job')
        })
    }
</script>

<div class="seg from" role="group" aria-label="Where to look">
    <button aria-pressed={source === 'here'} onclick={() => show('here')}>
        This computer
    </button>
    <button aria-pressed={source === 'github'} onclick={() => show('github')}>
        GitHub
    </button>
</div>
{#if (items?.length ?? 0) > FEW}
    <input
        class="input search"
        type="search"
        aria-label="Search your apps"
        placeholder="Search {items?.length} apps"
        autocomplete="off"
        bind:value={filter}
    />
{/if}
<div class="opt" role="group" aria-label="Your apps">
    {#each listed as app (app.path || app.address)}
        <button
            aria-pressed={picked.path === app.path
                && picked.address === app.address}
            disabled={adding.busy}
            onclick={() => {
                const { path, address, name, url } = app
                picked = { ...picked, path, address, name, url, project: '' }
            }}
        >
            {app.name}<small>
                {twice(app) ? `In ${app.inside}. ` : ''}{app.touched ?
                    `Last changed ${day(app.touched, Date.now())}`
                :   'Never changed'}
            </small>
        </button>
    {/each}
    {#if source === 'github' && hub?.problem}
        <p role="status">
            {stop(hub.problem.sentence)}
            {hub.problem.command ?
                'Run this in a terminal. This page sees it by itself.'
            :   ''}
        </p>
        {#if hub.problem.command}
            <Command command={hub.problem.command} />
        {/if}
    {:else if items && filter && listed.length === 0}
        <p class="q">
            No app has this name.
            <button class="lnk" onclick={() => (filter = '')}>Show all</button>
        </p>
    {:else if items?.length === 0}
        <p class="q">
            {source === 'here' ?
                `No ${home.apps.length > 0 ? 'other ' : ''}app was found on this computer. Look on GitHub, or give its folder below.`
            :   `No ${home.apps.length > 0 ? 'other ' : ''}app was found on your GitHub account.`}
        </p>
    {:else if !items}
        {@const failed = source === 'here' ? search.error : listing.error}
        <p class={failed ? 'wrong' : 'q'} role="status">
            {failed ? stop(failed) : 'Looking for your apps…'}
        </p>
    {/if}
    {#if listed.length < matching.length}
        <button class="lnk rest" onclick={() => (all = true)}>
            Show all {matching.length}
        </button>
    {/if}
</div>
{#if chosen}
    <label class="url">
        <span class="small">Its web address, if it has one</span>
        <input
            class="input"
            inputmode="url"
            autocomplete="off"
            autocapitalize="off"
            spellcheck="false"
            placeholder="example.com"
            bind:value={picked.url}
        />
    </label>
    <button class="btn solid" disabled={adding.busy} onclick={choose}>
        Choose {picked.name}
    </button>
{/if}
<form class="other" onsubmit={useOther}>
    <label for="other" class="small">
        Or paste its folder, or its GitHub address
    </label>
    <div class="field">
        <input
            id="other"
            autocomplete="off"
            autocapitalize="off"
            spellcheck="false"
            bind:value={other}
        />
        <button class="btn" disabled={adding.busy}>Use it</button>
    </div>
</form>
<p class="told" class:wrong={adding.error} role="status">
    {adding.error ? stop(adding.error)
    : adding.busy ?
        'Getting it ready. A copy from GitHub can take a few minutes.'
    :   ''}
</p>

<style>
    .from {
        margin-top: 20px;
    }
    .rest {
        justify-self: start;
        min-height: 44px;
    }
    .search {
        margin-top: 12px;
    }
    .search + .opt {
        margin-top: 12px;
    }
    .url,
    .other {
        display: grid;
        gap: 6px;
        margin-bottom: 14px;
    }
    .other {
        margin: 26px 0 0;
        padding-top: 20px;
        border-top: 1px solid var(--line);
    }
    .told {
        min-height: 3em;
        margin-top: 10px;
    }
    .btn.solid {
        width: 100%;
    }
</style>
