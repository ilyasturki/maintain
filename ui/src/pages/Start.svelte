<script lang="ts">
    import type { Ai, Home, Plan, Setup } from '../../../src/api/product.ts'
    import { get, on, post } from '../lib/api.ts'
    import { Engines } from '../lib/engines.svelte.ts'
    import { type Picked, forget, keep, kept } from '../lib/picked.ts'
    import { START_STEPS, go } from '../lib/router.svelte.ts'
    import { Action, loadHome } from '../lib/store.svelte.ts'
    import { JOBS, engineName, limitLine, payLine, stop } from '../lib/words.ts'
    import Command from '../parts/Command.svelte'
    import ChooseApp from '../parts/ChooseApp.svelte'
    import { BRAND } from '../../../src/core/brand.ts'

    let { step, home }: { step: string; home: Home } = $props()

    const NAMES = {
        ai: 'Your AI',
        app: 'Your app',
        job: 'Its job',
        plan: 'The plan',
    }
    const PLAN_SECONDS = 120
    const COPY_SECONDS = 15 * 60
    let picked = $state<Picked>(kept())
    $effect(() => keep(picked))

    let ai = $derived(home.ai)
    let fresh = $derived(home.apps.length === 0)
    let engine = $derived(engineName(ai))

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

    const starting = new Action()
    const start = () =>
        starting.run(async () => {
            const { path, address, focus, url, rule } = picked
            if (!focus) return
            const { id } = await post<'/api/setup/start'>(
                '/api/setup/start',
                { address: address || path, focus, url, rule },
                COPY_SECONDS,
            )
            forget()
            await loadHome()
            go(home.apps.length > 1 ? `#/apps/${on(id)}` : '#/')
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

<main class="wide">
    <a class="name" href="#/">
        <i class="mark"></i>{BRAND}{home.status.dry ? ', dry run' : ''}
    </a>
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
    <div class="in">
        {#if shown === 'ai'}
            {#if fresh}
                <h1 class="big" tabindex="-1">An AI looks after your apps.</h1>
                <p class="lead">
                    It repairs them, keeps them up to date and builds what you
                    ask. Nothing goes online without your yes, unless you allow
                    it.
                </p>
                <h2 class="sub">Which AI does the work?</h2>
            {:else}
                <h1 class="big" tabindex="-1">Which AI does the work?</h1>
            {/if}
            <div class="opt" role="radiogroup" aria-label="Your AI">
                {#each engines.list ?? [] as each (each.engine)}
                    <label class="row1 radio">
                        <input
                            type="radio"
                            name="ai"
                            checked={picking === each}
                            onchange={() => (wanted = each.engine)}
                        />
                        <span>
                            {engineName(each)}<small>
                                {each.connected ?
                                    `${payLine(each)} ${each.account ?? ''}`.trim()
                                :   stop(
                                        each.problem?.sentence
                                            ?? 'Not connected yet',
                                    )}
                            </small>
                        </span>
                    </label>
                {:else}
                    <p role="status">Looking for your AI…</p>
                {/each}
            </div>
            {#if picking?.connected}
                <p class="note" role="status">
                    {picking.note ? stop(picking.note) : ''}
                    It works with the {picking.billing === 'key' ?
                        'key set'
                    :   'account you are signed in to'} on this computer. {(
                        picking.engine === ai.engine
                    ) ?
                        limitLine(ai)
                    :   ''}
                </p>
                <button
                    class="btn main"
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
                        To use {engineName(picking)}, run this in a terminal.
                        This page sees it by itself.
                    </p>
                    <Command command={picking.problem.command} />
                {/if}
                <a class="btn later" href="#/start/app">
                    Go on without it for now
                </a>
            {/if}
        {:else if shown === 'app'}
            <h1 class="big" tabindex="-1">Which app should it look after?</h1>
            <ChooseApp bind:picked {home} />
        {:else if shown === 'job'}
            <h1 class="big" tabindex="-1">What is its job?</h1>
            <div class="opt" role="radiogroup" aria-label="Its job">
                {#each JOBS as job (job.id)}
                    <label class="row1 radio">
                        <input
                            type="radio"
                            name="job"
                            checked={picked.focus === job.id}
                            onchange={() =>
                                (picked = { ...picked, focus: job.id })}
                        />
                        <span>{job.name}<small>{job.line}</small></span>
                    </label>
                {/each}
            </div>
            {#if picked.focus}
                <a class="btn main" href="#/start/plan">See the plan</a>
            {/if}
        {:else}
            <h1 class="big" tabindex="-1">Nothing has started yet.</h1>
            {#if !planError}
                <p class="lead">
                    Once you press Start, this happens on {picked.name}, in this
                    order:
                </p>
            {/if}
            <div class="plan">
                {#if planError}
                    <p class="wrong" role="alert">{stop(planError)}</p>
                    <a class="btn main" href="#/start/app">
                        Choose another app
                    </a>
                {:else if !plan && slow}
                    <p role="status">
                        Looking at {picked.name} to write this list. It can take a
                        minute.
                    </p>
                {/if}
                <ol>
                    {#each plan?.sentences ?? [] as { sentence } (sentence)}
                        <li>{sentence}</li>
                    {/each}
                </ol>
            </div>
            {#if !planError}
                <label class="rule">
                    <span> Something it must never do? Only if you like </span>
                    <input
                        class="field"
                        autocomplete="off"
                        maxlength="300"
                        bind:value={picked.rule}
                    />
                </label>
                <p class="note">
                    Nothing goes online without your yes.
                    {plan && plan.mostADay > 0 ?
                        `It makes ${plan.mostADay} changes a day at most, besides what you ask for.`
                    :   ''}
                    {plan?.waits ? plan.waits
                    : ai.connected ? limitLine(ai)
                    : `${engine} is not connected yet, so only what needs no AI is done.`}
                </p>
                <button
                    class="btn main"
                    disabled={starting.busy || !plan}
                    onclick={start}
                >
                    Start looking after {picked.name}
                </button>
            {/if}
            {#if starting.error}
                <p class="wrong lead" role="alert">
                    {stop(starting.error)}
                </p>
            {/if}
        {/if}
    </div>
</main>

<style>
    main {
        padding-block: 17px 60px;
    }
    .name {
        display: inline-block;
        padding: 6px 0;
        text-decoration: none;
    }
    nav {
        display: flex;
        flex-wrap: wrap;
        gap: 2px 20px;
        margin: 14px 0 26px;
    }
    nav > * {
        padding: 10px 0 7px;
        text-decoration: none;
        border-bottom: 2px solid transparent;
    }
    nav span {
        color: var(--soft);
    }
    nav a:hover,
    nav [aria-current='step'] {
        border-color: var(--ink);
    }
    .in {
        max-width: 680px;
    }
    .lead {
        margin: 12px 0;
        font-size: 1.25rem;
        line-height: 1.35;
        text-wrap: pretty;
    }
    .opt {
        margin: 18px 0;
    }
    .note {
        margin-bottom: 18px;
        text-wrap: pretty;
    }
    .rule {
        display: block;
        margin-bottom: 18px;
    }
    .plan {
        margin: 20px 0;
        min-height: 15.5rem;
    }
    .plan li {
        padding: 13px 0 10px;
        border-top: 1.5px solid var(--ink);
        font-size: 1.25rem;
        line-height: 1.25;
    }
    .plan .btn,
    .later {
        margin-top: 18px;
    }
    @media (max-width: 700px) {
        .in :global(.btn.main) {
            width: 100%;
        }
    }
</style>
