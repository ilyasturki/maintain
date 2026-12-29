<script lang="ts">
    import type {
        FoundApp,
        GitHub as GitHubState,
        Home,
        Repositories,
        Setup,
        WaysIn,
    } from '../../../src/api/product.ts'
    import { Refused, get, post } from '../lib/api.ts'
    import { recall, remember } from '../lib/kept.ts'
    import { go } from '../lib/router.svelte.ts'
    import { Action } from '../lib/store.svelte.ts'
    import type { Picked } from '../lib/picked.ts'
    import { day, stop } from '../lib/words.ts'
    import Command from './Command.svelte'
    import GitHubDoor from './GitHubDoor.svelte'

    let { picked = $bindable(), home }: { picked: Picked; home: Home } =
        $props()

    type Item = Pick<Picked, 'path' | 'address' | 'name' | 'url'> & {
        inside: string
        touched: string | null
    }

    const FEW = 6
    const EVERY_MS = 5000
    const COPY_SECONDS = 15 * 60
    const LOOK_SECONDS = 120

    type Source = 'here' | 'github' | 'else'
    const SOURCE = 'start-source'
    const PASTED = 'start-pasted'
    let source = $state<Source | null>(
        picked.address ? 'github' : recall<Source | null>(SOURCE, null),
    )
    let hosted = $state<boolean | null>(null)
    let found = $state.raw<FoundApp[] | null>(null)
    let hub = $state.raw<Repositories | null>(null)
    let filter = $state('')
    let all = $state(false)
    let github = $state.raw<GitHubState | null>(null)
    let other = $state(recall(PASTED, ''))
    $effect(() => remember(PASTED, other))
    const SOURCES: [Source, string][] = [
        ['here', 'This computer'],
        ['github', 'GitHub'],
        ['else', 'Somewhere else'],
    ]
    const search = new Action()
    const listing = new Action()
    const adding = new Action()

    const taken = (projectId: string | null): boolean =>
        home.apps.some((app) => app.id === projectId && app.focus !== null)
    const parent = (path: string): string => path.split('/').at(-2) ?? ''
    let items = $derived.by((): Item[] | null =>
        source === 'else' ? null
        : source === 'here' ?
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

    // What GitHub itself can be asked for, where Maintain was set up on it.
    let door = $derived(
        github && (github.canConnect || github.through === 'app') ?
            github
        :   null,
    )
    $effect(() => {
        void search.run(async () => {
            hosted = (await get<WaysIn>('/api/ways-in')).hosted
            source ??= hosted ? 'github' : 'here'
            if (!hosted) found = (await get<Setup>('/api/setup')).apps
        })
    })
    const read = () =>
        listing.run(async () => {
            ;[hub, github] = await Promise.all([
                get<Repositories>('/api/repositories', LOOK_SECONDS),
                get<GitHubState>('/api/github', LOOK_SECONDS),
            ])
        })
    $effect(() => {
        if (source !== 'github' && source !== 'else') return
        void read()
        const timer = setInterval(read, EVERY_MS)
        return () => clearInterval(timer)
    })

    function show(which: Source): void {
        source = which
        remember(SOURCE, which)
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
                sessionStorage.removeItem(PASTED)
                go('#/start/plan')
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

{#snippet paste(label: string, use: string)}
    <form class="other" onsubmit={useOther}>
        <label for="other">{label}</label>
        <div class="pair">
            <input
                class="field"
                id="other"
                autocomplete="off"
                autocapitalize="off"
                spellcheck="false"
                enterkeyhint="go"
                bind:value={other}
            />
            <button
                class="btn"
                class:main={source === 'else'}
                disabled={adding.busy}
            >
                {use}
            </button>
        </div>
    </form>
    {#if !chosen}{@render told()}{/if}
    {#if source === 'else' && adding.error && door}
        <GitHubDoor github={door} changed={read} />
    {/if}
{/snippet}

<div class="btns" role="group" aria-label="Where to look">
    {#each SOURCES as [id, label] (id)}
        {#if id !== 'here' || hosted === false}
            <button
                class="btn"
                class:main={source === id}
                aria-pressed={source === id}
                onclick={() => show(id)}
            >
                {label}
            </button>
        {/if}
    {/each}
</div>
{#if source === 'else'}
    <h2 class="sub">Ask the AI that made it.</h2>
    <p>Tell it: “Put my app on GitHub and give me the link.”</p>
    <p>GitHub keeps a copy of apps, and repairs start from that copy.</p>
    {@render paste('Paste the link', 'Continue')}
{:else if source}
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
            {#if !door}
                <p role="status">
                    {stop(hub.problem.sentence)}
                    {hosted ? 'The person who runs this can connect it.'
                    : hub.problem.command ?
                        'Run this in a terminal. This page sees it by itself.'
                    :   ''}
                </p>
                {#if hub.problem.command && !hosted}
                    <Command command={hub.problem.command} />
                {/if}
            {/if}
        {:else if items && filter && listed.length === 0}
            <p>
                No app has this name.
                <button class="tap" onclick={() => (filter = '')}>
                    Show all
                </button>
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
                choose(
                    chosen.address || chosen.path,
                    chosen.name,
                    url,
                    chosen.url,
                )}
        >
            {url && url === unopened ? 'Keep it, and choose' : 'Choose'}
            {chosen.name}
        </button>
        {@render told()}
    {/if}
    {#if source === 'here'}
        {@render paste('Or paste its folder', 'Use it')}
    {:else if door}
        <GitHubDoor github={door} changed={read} />
    {/if}
{:else if search.error}
    <p class="wrong" role="alert">{stop(search.error)}</p>
{/if}

<style>
    p {
        margin-top: 10px;
        text-wrap: pretty;
    }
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
