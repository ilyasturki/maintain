<script lang="ts">
    import type {
        Ai,
        Focus,
        FoundApp,
        Home,
        Plan,
        Setup,
    } from '../../../src/api/product.ts'
    import { get, post } from '../lib/api.ts'
    import { Engines } from '../lib/engines.svelte.ts'
    import { START_STEPS, go } from '../lib/router.svelte.ts'
    import { Action, loadHome } from '../lib/store.svelte.ts'
    import {
        JOBS,
        capital,
        day,
        engineName,
        limitLine,
        planName,
        stop,
    } from '../lib/words.ts'
    import Command from '../parts/Command.svelte'
    import Glass from '../parts/Glass.svelte'

    let { step, home }: { step: string; home: Home } = $props()

    const NAMES = {
        ai: 'Your AI',
        app: 'Your app',
        job: 'Its job',
        plan: 'The plan',
    }
    const KEPT = 'start'
    const PLAN_SECONDS = 120
    type Picked = {
        path: string
        name: string
        url: string
        focus: Focus | null
    }
    const kept = (): Picked => {
        try {
            const saved = JSON.parse(
                sessionStorage.getItem(KEPT) ?? '',
            ) as Picked
            if (typeof saved.path === 'string') return saved
        } catch {}
        return { path: '', name: '', url: '', focus: null }
    }
    let picked = $state<Picked>(kept())
    $effect(() => sessionStorage.setItem(KEPT, JSON.stringify(picked)))

    let ai = $derived(home.ai)
    let engine = $derived(engineName(ai))

    let found = $state.raw<FoundApp[] | null>(null)
    let filter = $state('')
    let folder = $state('')
    const search = new Action()
    const taken = (app: FoundApp): boolean =>
        home.apps.some((a) => a.id === app.projectId && a.focus !== null)
    let free = $derived((found ?? []).filter((app) => !taken(app)))
    let matching = $derived(
        free.filter((app) =>
            app.name.toLowerCase().includes(filter.trim().toLowerCase()),
        ),
    )
    const FEW = 6
    let all = $state(false)
    let listed = $derived(all || filter ? matching : matching.slice(0, FEW))
    const twice = (app: FoundApp): boolean =>
        free.filter((other) => other.name === app.name).length > 1
    const inside = (app: FoundApp): string => app.path.split('/').at(-2) ?? ''

    $effect(() => {
        if (step !== 'app' || found) return
        void search.run(async () => {
            found = (await get<Setup>('/api/setup')).apps
        })
    })

    const engines = new Engines()
    $effect(() => (step === 'ai' ? engines.watch() : undefined))
    let wanted = $state<Ai['engine'] | null>(null)
    let picking = $derived(
        engines.list?.find((each) =>
            wanted ? each.engine === wanted : each.chosen,
        ) ?? null,
    )
    const useAi = async (id: Ai['engine']): Promise<void> => {
        if (await engines.use(id)) go('#/start/app')
    }

    let plan = $state.raw<Plan | null>(null)
    let planError = $state('')
    let slow = $state(false)
    $effect(() => {
        const { path, focus } = picked
        if (step !== 'plan' || !path || !focus) return
        plan = null
        planError = ''
        slow = false
        let left = false
        const timer = setTimeout(() => (slow = true), 300)
        const query = new URLSearchParams({ dir: path, path, focus })
        const look = async (): Promise<void> => {
            try {
                const setup = await get<Setup>(
                    `/api/setup?${query}`,
                    PLAN_SECONDS,
                )
                if (!left) plan = setup.plan
            } catch (error) {
                if (!left) planError = (error as Error).message
            } finally {
                clearTimeout(timer)
            }
        }
        void look()
        return () => {
            left = true
            clearTimeout(timer)
        }
    })

    const nameIn = (path: string): string =>
        path.replace(/\/+$/, '').split('/').at(-1) ?? path
    function useFolder(event: SubmitEvent): void {
        event.preventDefault()
        const path = folder.trim()
        if (!path) return
        void search.run(async () => {
            const query = new URLSearchParams({ dir: path })
            const { apps } = await get<Setup>(`/api/setup?${query}`)
            if (!apps.some((app) => app.path === path.replace(/\/+$/, ''))) {
                query.set('path', path)
                await get<Setup>(`/api/setup?${query}`, PLAN_SECONDS)
            }
            picked = { ...picked, path, name: nameIn(path), url: '' }
            go('#/start/job')
        })
    }

    const starting = new Action()
    const start = () =>
        starting.run(async () => {
            const { path, focus, url } = picked
            if (!focus) return
            const project = await post<'/api/setup/start'>('/api/setup/start', {
                path,
                focus,
                ...(url.trim() ? { url: url.trim() } : {}),
            })
            sessionStorage.removeItem(KEPT)
            await loadHome()
            go(
                home.apps.length > 1 ?
                    `#/apps/${encodeURIComponent(project.id)}`
                :   '#/',
            )
        })

    let reach = $derived(
        !picked.path ? 1
        : !picked.focus ? 2
        : 3,
    )
    let place = $derived(
        Math.max(0, START_STEPS.indexOf(step as (typeof START_STEPS)[number])),
    )
    let shown = $derived(START_STEPS[Math.min(place, reach)] ?? 'ai')
</script>

<main class="page">
    <nav aria-label="Steps">
        {#each START_STEPS as each, i (each)}
            {#if i <= reach}
                <a
                    href="#/start/{each}"
                    aria-current={shown === each ? 'step' : undefined}
                >
                    {NAMES[each]}
                </a>
            {:else}
                <span>{NAMES[each]}</span>
            {/if}
        {/each}
    </nav>
    <div class="start" class:pictured={picked.name}>
        <div class="ask">
            {#if shown === 'ai'}
                <h1 tabindex="-1">Which AI does the work?</h1>
                <div class="opt" role="group" aria-label="Your AI">
                    {#each engines.list ?? [] as each (each.engine)}
                        <button
                            aria-pressed={picking === each}
                            onclick={() => (wanted = each.engine)}
                        >
                            {engineName(each)}<small>
                                {each.connected ?
                                    (each.billing === 'key' ?
                                        'Your API key, paid as you use it.'
                                    :   `${capital(planName(each))}, nothing more to pay.`)
                                    + (each.account ? ` ${each.account}` : '')
                                :   stop(
                                        each.problem?.sentence
                                            ?? 'Not connected yet',
                                    )}
                            </small>
                        </button>
                    {:else}
                        <p class="q" role="status">Looking for your AI…</p>
                    {/each}
                </div>
                {#if picking?.connected}
                    <p class="small q note" role="status">
                        {picking.note ? stop(picking.note) : ''}
                        It works with the {picking.billing === 'key' ?
                            'key set'
                        :   'account you are signed in to'} on this computer{(
                            picking.engine === ai.engine
                        ) ?
                            `, and ${limitLine(ai)}`
                        :   ''}.
                    </p>
                    <button
                        class="btn solid"
                        disabled={engines.choosing.busy}
                        onclick={() => useAi(picking.engine)}
                    >
                        Use {engineName(picking)}
                    </button>
                    {#if engines.choosing.error}
                        <p class="wrong" role="alert">
                            {stop(engines.choosing.error)}
                        </p>
                    {/if}
                {:else if picking}
                    {#if picking.problem?.command}
                        <p class="lead" role="status">
                            To use {engineName(picking)}, run this in a
                            terminal. This page sees it by itself.
                        </p>
                        <Command command={picking.problem.command} />
                    {/if}
                    <a class="lnk later" href="#/start/app">
                        Go on without it for now
                    </a>
                {/if}
            {:else if shown === 'app'}
                <h1 tabindex="-1">Which app should it look after?</h1>
                {#if free.length > FEW}
                    <input
                        class="input search"
                        type="search"
                        aria-label="Search your apps"
                        placeholder="Search {free.length} apps"
                        autocomplete="off"
                        bind:value={filter}
                    />
                {/if}
                <div
                    class="opt"
                    role="group"
                    aria-label="Apps found on this computer"
                >
                    {#each listed as app (app.path)}
                        <button
                            aria-pressed={picked.path === app.path}
                            onclick={() =>
                                (picked = {
                                    ...picked,
                                    path: app.path,
                                    name: app.name,
                                    url: '',
                                })}
                        >
                            {app.name}<small>
                                {twice(app) ? `In ${inside(app)}. ` : ''}{(
                                    app.lastTouchedAt
                                ) ?
                                    `Last changed ${day(app.lastTouchedAt, Date.now())}`
                                :   'Never changed'}
                            </small>
                        </button>
                    {/each}
                    {#if found && filter && listed.length === 0}
                        <p class="q">
                            No app has this name.
                            <button class="lnk" onclick={() => (filter = '')}>
                                Show all
                            </button>
                        </p>
                    {:else if found && free.length === 0}
                        <p class="q">
                            No {home.apps.length > 0 ? 'other ' : ''}app was
                            found on this computer. Give its folder below.
                        </p>
                    {:else if !found && search.busy}
                        <p class="q" role="status">Looking for your apps…</p>
                    {/if}
                    {#if listed.length < matching.length}
                        <button class="lnk rest" onclick={() => (all = true)}>
                            Show all {matching.length}
                        </button>
                    {/if}
                </div>
                {#if picked.path}
                    <label class="url">
                        <span class="small">
                            Its web address, if it has one
                        </span>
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
                    <a class="btn solid" href="#/start/job">
                        Choose {picked.name}
                    </a>
                {/if}
                <form class="other" onsubmit={useFolder}>
                    <label for="folder" class="small">
                        Or its folder on this computer
                    </label>
                    <div class="field">
                        <input
                            id="folder"
                            autocomplete="off"
                            autocapitalize="off"
                            spellcheck="false"
                            bind:value={folder}
                        />
                        <button class="btn" disabled={search.busy}>
                            Use it
                        </button>
                    </div>
                    {#if search.error}
                        <p class="wrong" role="alert">{stop(search.error)}</p>
                    {/if}
                </form>
            {:else if shown === 'job'}
                <h1 tabindex="-1">What is its job?</h1>
                <div class="opt" role="group" aria-label="Its job">
                    {#each JOBS as job (job.id)}
                        <button
                            aria-pressed={picked.focus === job.id}
                            onclick={() =>
                                (picked = { ...picked, focus: job.id })}
                        >
                            {job.name}<small>{job.line}</small>
                        </button>
                    {/each}
                </div>
                {#if picked.focus}
                    <a class="btn solid" href="#/start/plan">See the plan</a>
                {/if}
            {:else}
                <h1 tabindex="-1">Nothing has started yet.</h1>
                <p class="q lead">
                    Once you press Start, this happens on {picked.name}, in this
                    order:
                </p>
                <div class="plan">
                    {#if planError}
                        <p class="wrong" role="alert">{stop(planError)}</p>
                    {:else if !plan && slow}
                        <p class="q" role="status">
                            Looking at {picked.name} to write this list. It can take
                            a minute.
                        </p>
                    {/if}
                    <ol>
                        {#each plan?.sentences ?? [] as { sentence } (sentence)}
                            <li>{sentence}</li>
                        {/each}
                    </ol>
                </div>
                <p class="small q note">
                    Nothing goes online without your yes.
                    {ai.connected ?
                        plan?.share && ai.dailyUsd === null ?
                            `${engine} spends at most ${plan.share}% of your week on it.`
                        :   `${engine} ${limitLine(ai)}.`
                    :   `${engine} is not connected yet, so only what needs no AI is done.`}
                </p>
                <button
                    class="btn solid"
                    disabled={starting.busy || !plan}
                    onclick={start}
                >
                    Start looking after {picked.name}
                </button>
                {#if starting.error}
                    <p class="wrong lead" role="alert">
                        {stop(starting.error)}
                    </p>
                {/if}
            {/if}
        </div>
        {#if picked.name && shown !== 'ai'}
            <div class="window">
                <Glass name={picked.name} picture={null} look="dimmed" />
                <p class="small q">{picked.name}. Nobody looks after it yet.</p>
            </div>
        {/if}
    </div>
</main>

<style>
    nav {
        display: flex;
        flex-wrap: wrap;
        gap: 4px;
        margin: 4px 0 20px -10px;
    }
    nav > * {
        display: flex;
        align-items: center;
        min-height: 44px;
        padding: 0 10px;
        color: var(--ink-2);
        font-size: 0.8125rem;
        border-bottom: 2px solid transparent;
    }
    nav span {
        opacity: 0.6;
    }
    nav [aria-current='step'] {
        color: var(--ink);
        border-color: var(--ink);
    }
    .start {
        display: grid;
        grid-template-columns: minmax(0, 1fr);
        gap: 26px;
    }
    .window {
        display: none;
    }
    .window p {
        padding-top: 12px;
    }
    .lead {
        margin: 12px 0;
        text-wrap: pretty;
    }
    .note {
        margin-bottom: 14px;
    }
    .opt {
        display: grid;
        gap: 8px;
        margin: 20px 0;
    }
    .opt button:not(.lnk) {
        padding: 14px 16px;
        border-radius: 8px;
        box-shadow: inset 0 0 0 1px var(--line);
        min-height: 56px;
        overflow-wrap: anywhere;
    }
    .opt small {
        display: block;
        font-size: 0.8125rem;
        color: var(--ink-2);
    }
    .opt button[aria-pressed='true'] {
        background: var(--field);
        box-shadow: inset 0 0 0 2px var(--ink);
    }
    .rest {
        justify-self: start;
        min-height: 44px;
    }
    .search {
        margin-top: 20px;
    }
    .search + .opt {
        margin-top: 12px;
    }
    .plan {
        margin: 20px 0;
        min-height: 15.5rem;
    }
    .plan ol {
        list-style: none;
    }
    .plan li {
        padding: 13px 0;
        border-top: 1px solid var(--line);
    }
    .plan li:last-child {
        border-bottom: 1px solid var(--line);
    }
    .btn.solid {
        width: 100%;
    }
    .url,
    .other {
        display: grid;
        gap: 6px;
        margin-bottom: 14px;
    }
    .other {
        margin: 28px 0 0;
        padding-top: 18px;
        border-top: 1px solid var(--line);
    }
    .later {
        margin-top: 18px;
        min-height: 44px;
    }
    @media (hover: hover) {
        nav a:hover {
            color: var(--ink);
        }
        .opt button:not(.lnk):hover {
            background: var(--field);
        }
    }
    @media (min-width: 1000px) {
        .start {
            grid-template-columns: 400px minmax(0, 1fr);
            column-gap: 100px;
            align-items: start;
        }
        .window {
            display: block;
            max-width: 640px;
            margin-top: 8px;
        }
    }
</style>
