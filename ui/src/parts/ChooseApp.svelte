<script lang="ts">
    import type {
        FoundApp,
        Home,
        Repositories,
        Setup,
    } from '../../../src/api/product.ts'
    import { Refused, get, post } from '../lib/api.ts'
    import { go } from '../lib/router.svelte.ts'
    import { Action } from '../lib/store.svelte.ts'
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
    const isPicked = (app: Item): boolean =>
        app.address ?
            picked.address === app.address
        :   picked.address === '' && picked.path === app.path
    let listed = $derived(
        all || filter ? matching : (
            matching.filter((app, i) => i < FEW || isPicked(app))
        ),
    )
    const twice = (app: Item): boolean =>
        (items ?? []).filter(({ name }) => name === app.name).length > 1
    let chosen = $derived(listed.find(isPicked))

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
        other = ''
        unopened = null
        adding.error = null
    }

    let unopened = $state<string | null>(null)
    let url = $derived(picked.url.trim())

    const choose = (given: string, name: string, at: string, known: string) =>
        adding.run(async () => {
            const sure = at === '' || at === known || at === unopened
            try {
                const app = await post<'/api/setup/choose'>(
                    '/api/setup/choose',
                    { address: given, url: at, sure },
                    COPY_SECONDS,
                )
                picked = { ...picked, ...app, name: name || app.name, url: at }
                go('#/start/job')
            } catch (error) {
                if (error instanceof Refused && error.status === 409)
                    unopened = at
                throw error
            }
        })

    function useOther(event: SubmitEvent): void {
        event.preventDefault()
        const given = other.trim()
        if (given) void choose(given, '', '', '')
    }
</script>

{#snippet told()}
    <p class="told" class:wrong={adding.error} role="status">
        {adding.error ? stop(adding.error)
        : adding.busy ?
            'Getting it ready. A copy from GitHub can take a few minutes.'
        :   ''}
    </p>
{/snippet}

<div class="btns" role="group" aria-label="Where to look">
    <button
        class="btn"
        class:main={source === 'here'}
        aria-pressed={source === 'here'}
        onclick={() => show('here')}
    >
        This computer
    </button>
    <button
        class="btn"
        class:main={source === 'github'}
        aria-pressed={source === 'github'}
        onclick={() => show('github')}
    >
        GitHub
    </button>
</div>
{#if (items?.length ?? 0) > FEW}
    <input
        class="field search"
        type="search"
        aria-label="Search your apps"
        placeholder="Search {items?.length} apps"
        autocomplete="off"
        bind:value={filter}
    />
{/if}
<div class="opt" role="radiogroup" aria-label="Your apps">
    {#each listed as app (app.path || app.address)}
        <label class="row1 radio">
            <input
                type="radio"
                name="app"
                checked={isPicked(app)}
                disabled={adding.busy}
                onchange={() => {
                    const { path, address, name, url } = app
                    picked = { ...picked, path, address, name, url }
                    unopened = null
                }}
            />
            <span>
                {app.name}<small>
                    {twice(app) ? `In ${app.inside}. ` : ''}{app.touched ?
                        `Last changed ${day(app.touched, Date.now())}`
                    :   'Never changed'}
                </small>
            </span>
        </label>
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
        <p>
            No app has this name.
            <button class="tap" onclick={() => (filter = '')}>Show all</button>
        </p>
    {:else if items?.length === 0}
        <p>
            {source === 'here' ?
                `No ${home.apps.length > 0 ? 'other ' : ''}app was found on this computer. Look on GitHub, or give its folder below.`
            :   `No ${home.apps.length > 0 ? 'other ' : ''}app was found on your GitHub account.`}
        </p>
    {:else if !items}
        {@const failed = source === 'here' ? search.error : listing.error}
        <p class:wrong={failed} role="status">
            {failed ? stop(failed) : 'Looking for your apps…'}
        </p>
    {/if}
    {#if listed.length < matching.length}
        <button class="btn rest" onclick={() => (all = true)}>
            Show all {matching.length}
        </button>
    {/if}
</div>
{#if chosen}
    <label class="url">
        <span>Its web address, if it has one</span>
        <input
            class="field"
            inputmode="url"
            autocomplete="off"
            autocapitalize="off"
            spellcheck="false"
            placeholder="example.com"
            bind:value={picked.url}
        />
    </label>
    <button
        class="btn main"
        disabled={adding.busy}
        onclick={() =>
            choose(chosen.address || chosen.path, chosen.name, url, chosen.url)}
    >
        {url && url === unopened ? 'Keep it, and choose' : 'Choose'}
        {chosen.name}
    </button>
    {@render told()}
{/if}
<form class="other" onsubmit={useOther}>
    <label for="other"> Or paste its folder, or its GitHub address </label>
    <div class="pair">
        <input
            class="field"
            id="other"
            autocomplete="off"
            autocapitalize="off"
            spellcheck="false"
            bind:value={other}
        />
        <button class="btn" disabled={adding.busy}>Use it</button>
    </div>
</form>
{#if !chosen}{@render told()}{/if}

<style>
    .opt {
        margin: 18px 0;
    }
    .rest {
        margin-top: 8px;
    }
    .search {
        margin-top: 18px;
    }
    .url {
        display: block;
        margin-bottom: 18px;
    }
    .other {
        margin-top: 26px;
        padding-top: 14px;
        border-top: 1.5px solid var(--ink);
    }
    .pair {
        display: grid;
        grid-template-columns: 1fr auto;
        align-items: end;
        gap: 14px;
    }
    .told {
        min-height: 3em;
        margin-top: 10px;
    }
</style>
