<script lang="ts">
    import type { Ai, Home, Plan, Setup } from '../../../src/api/product.ts'
    import { get, on, post } from '../lib/api.ts'
    import { Engines } from '../lib/engines.svelte.ts'
    import { type Picked, forget, keep, kept } from '../lib/picked.ts'
    import { START_STEPS, go } from '../lib/router.svelte.ts'
    import { Action, loadHome } from '../lib/store.svelte.ts'
    import {
        JOBS,
        capital,
        engineName,
        limitLine,
        planName,
        stop,
    } from '../lib/words.ts'
    import Command from '../parts/Command.svelte'
    import ChooseApp from '../parts/ChooseApp.svelte'
    import Glass from '../parts/Glass.svelte'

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
                {#if fresh}
                    <h1 tabindex="-1">An AI looks after your apps.</h1>
                    <p class="q lead">
                        It repairs them, keeps them up to date and builds what
                        you ask. Nothing goes online without your yes, unless
                        you allow it.
                    </p>
                    <h2 class="question">Which AI does the work?</h2>
                {:else}
                    <h1 tabindex="-1">Which AI does the work?</h1>
                {/if}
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
                        :   'account you are signed in to'} on this computer. {(
                            picking.engine === ai.engine
                        ) ?
                            limitLine(ai)
                        :   ''}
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
                <ChooseApp bind:picked {home} />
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
                {#if !planError}
                    <p class="q lead">
                        Once you press Start, this happens on {picked.name}, in
                        this order:
                    </p>
                {/if}
                <div class="plan">
                    {#if planError}
                        <p class="wrong" role="alert">{stop(planError)}</p>
                        <a class="btn solid other" href="#/start/app">
                            Choose another app
                        </a>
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
                {#if !planError}
                    <label class="rule">
                        <span>
                            Something it must never do? Only if you like
                        </span>
                        <input
                            class="input"
                            autocomplete="off"
                            maxlength="300"
                            bind:value={picked.rule}
                        />
                    </label>
                    <p class="small q note">
                        Nothing goes online without your yes.
                        {plan && plan.mostADay > 0 ?
                            `It makes ${plan.mostADay} changes a day at most, besides what you ask for.`
                        :   ''}
                        {plan?.waits ? plan.waits
                        : ai.connected ? limitLine(ai)
                        : `${engine} is not connected yet, so only what needs no AI is done.`}
                    </p>
                    <button
                        class="btn solid"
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
        {#if fresh && shown === 'ai'}
            <div class="window">
                <Glass name="Your app" picture={null} look="bright" />
                <p class="small q">
                    Each app is a window. It lights up while the AI works on it.
                </p>
            </div>
        {:else if picked.name && shown !== 'ai'}
            <div class="window">
                <Glass name={picked.name} picture={null} look="dimmed" />
                <p class="small q">{picked.name}</p>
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
    .question {
        margin-top: 26px;
    }
    .note {
        margin-bottom: 14px;
    }
    .rule {
        display: grid;
        gap: 8px;
        margin-bottom: 14px;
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
    .other {
        margin-top: 18px;
    }
    .later {
        margin-top: 18px;
        min-height: 44px;
    }
    @media (hover: hover) {
        nav a:hover {
            color: var(--ink);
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
