<script lang="ts">
    import type {
        EngineChoice,
        Home,
        Plan,
        Setup,
        Telling,
        WayIn as Way,
    } from '../../../src/api/product.ts'
    import { get, on, post } from '../lib/api.ts'
    import { Engines } from '../lib/engines.svelte.ts'
    import { recall, remember } from '../lib/kept.ts'
    import { type Picked, forget, keep, kept } from '../lib/picked.ts'
    import { go } from '../lib/router.svelte.ts'
    import { Action, loadHome } from '../lib/store.svelte.ts'
    import { canBeTold } from '../lib/tell.ts'
    import {
        JOBS,
        engineName,
        hostOf,
        limitLine,
        payLine,
        stop,
    } from '../lib/words.ts'
    import Band from '../parts/Band.svelte'
    import ChooseApp from '../parts/ChooseApp.svelte'
    import Page from '../parts/Page.svelte'
    import WayIn from '../parts/WayIn.svelte'

    let { step, home }: { step: string; home: Home } = $props()

    const STEPS = [
        'hello',
        'ai',
        'claude',
        'chatgpt',
        'key',
        'neither',
        'app',
        'plan',
    ]
    const LAST = 'start-at'
    const PLAN_SECONDS = 120
    const COPY_SECONDS = 15 * 60
    let picked = $state<Picked>(kept())
    $effect(() => keep(picked))

    let ai = $derived(home.ai)
    let fresh = $derived(home.apps.length === 0)
    let shown = $derived.by(() => {
        const at = step || recall(LAST, fresh ? 'hello' : 'ai')
        return (
            !STEPS.includes(at) ? 'ai'
            : at === 'plan' && !picked.path ? 'app'
            : at
        )
    })
    $effect(() => remember(LAST, shown))

    const engines = new Engines()
    let asksAi = $derived(!['hello', 'app', 'plan'].includes(shown))
    $effect(() => (asksAi ? engines.watch() : undefined))
    const WAYS: Record<Way, { name: string; title: string }> = {
        claude: { name: 'Claude', title: 'Sign in to Claude.' },
        chatgpt: { name: 'ChatGPT', title: 'Sign in to ChatGPT.' },
        key: { name: 'I have a key', title: 'Give it an AI key.' },
    }
    let offered = $derived(engines.ways?.ways.map(({ way }) => way) ?? [])
    let ready = $derived(engines.list?.filter((each) => each.connected) ?? [])
    let toGive = $derived(
        offered.filter(
            (way) => !ready.some((each) => WAYS[way].name === engineName(each)),
        ),
    )
    // Where only a key is taken, there is nothing to choose.
    let way = $derived.by((): Way | null => {
        if (shown === 'claude' || shown === 'chatgpt' || shown === 'key')
            return shown
        const onlyKey = offered.length === 1 && offered[0] === 'key'
        return shown === 'ai' && onlyKey && ready.length === 0 ? 'key' : null
    })
    const next = (): void => go(picked.path ? '#/start/plan' : '#/start/app')
    const useAi = async (id: EngineChoice['engine']): Promise<void> => {
        if (await engines.use(id)) next()
    }

    let plan = $state.raw<Plan | null>(null)
    let planError = $state('')
    let slow = $state(false)
    let toPlan = $derived(shown === 'plan')
    let path = $derived(picked.path)
    let focus = $derived(picked.focus)
    $effect(() => {
        if (!toPlan) return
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

    const worthOffering = async (): Promise<boolean> =>
        canBeTold() !== 'no'
        || (await get<Telling>('/api/push').catch(() => null))?.mail.offered
            === true

    const starting = new Action()
    const start = () =>
        starting.run(async () => {
            const { address, url, rule } = picked
            const first = fresh
            const { id } = await post<'/api/setup/start'>(
                '/api/setup/start',
                {
                    address: address || path,
                    focus,
                    freedom: 'small',
                    url,
                    rule,
                },
                COPY_SECONDS,
            )
            sessionStorage.removeItem(LAST)
            forget()
            await loadHome()
            const offer = first && (await worthOffering()) ? '?open=offer' : ''
            go(`${home.apps.length > 1 ? `#/apps/${on(id)}` : '#/'}${offer}`)
        })

    let back = $derived.by((): string | null => {
        if (shown === 'plan') return '#/start/app'
        if (shown === 'app') return fresh ? '#/start/ai' : '#/'
        if (shown === 'ai') return fresh ? '#/start/hello' : '#/'
        return shown === 'hello' ? null : '#/start/ai'
    })
</script>

{#snippet without()}
    <a class="btn" href="#/start/app">Go on without it for now</a>
{/snippet}

<main>
    <Page
        name={picked.name || hostOf(picked.url) || 'Your app'}
        url={null}
        shot={null}
        band={{ key: shown, at: null }}
    >
        {@const no =
            back === null ? null : { label: 'Back', act: () => go(back ?? '') }}
        {@const { dry } = home.status}
        {#if shown === 'hello'}
            <Band
                title="An AI looks after your app."
                {dry}
                yes={{ label: 'Start', act: () => go('#/start/ai') }}
            >
                <p>It repairs your app and keeps it up to date.</p>
                <p>Only you see this yellow. Your customers never do.</p>
            </Band>
        {:else if way}
            <Band title={WAYS[way].title} {no} {dry}>
                {#if engines.ways && engines.list}
                    <WayIn
                        {way}
                        ways={engines.ways}
                        engines={engines.list}
                        done={next}
                    />
                {:else if engines.error}
                    <p class="wrong" role="alert">{stop(engines.error)}</p>
                {/if}
                {#if shown === 'ai'}
                    <div class="btns">{@render without()}</div>
                {/if}
            </Band>
        {:else if shown === 'ai'}
            <Band
                title={ready.length > 0 ?
                    'Which AI does the work?'
                :   'Which one do you pay for already?'}
                error={engines.choosing.error}
                {no}
                {dry}
            >
                <p>It does the repairs, on your own account.</p>
                {#each ready as each (each.engine)}
                    <p role="status">
                        {engineName(each)} is ready here. {payLine(each)}
                        {each.account ?? ''}
                        {each.note ? stop(each.note) : ''}
                    </p>
                {/each}
                {#if !engines.ways || !engines.list}
                    <p class:wrong={engines.error} role="status">
                        {engines.error ?
                            stop(engines.error)
                        :   'Looking for your AI…'}
                    </p>
                {/if}
                {#snippet more()}
                    {#each ready as each (each.engine)}
                        <button
                            class="btn main"
                            disabled={engines.choosing.busy}
                            onclick={() => useAi(each.engine)}
                        >
                            Use {engineName(each)}
                        </button>
                    {/each}
                    {#each toGive as each (each)}
                        <a
                            class="btn"
                            class:main={ready.length === 0 && each !== 'key'}
                            href="#/start/{each}"
                        >
                            {WAYS[each].name}
                        </a>
                    {/each}
                    {#if offered.length > 0 && ready.length === 0}
                        <a class="btn" href="#/start/neither">Neither</a>
                    {/if}
                {/snippet}
            </Band>
        {:else if shown === 'neither'}
            <Band title="You need one of the two." {no} {dry}>
                <p>
                    You pay them, not us, and any paid plan will do. Come back
                    when you have it.
                </p>
                {#snippet more()}
                    <a
                        class="btn"
                        href="https://claude.ai"
                        target="_blank"
                        rel="noreferrer"
                    >
                        See Claude
                    </a>
                    <a
                        class="btn"
                        href="https://chatgpt.com"
                        target="_blank"
                        rel="noreferrer"
                    >
                        See ChatGPT
                    </a>
                    <a class="btn main" href="#/start/ai">I have one now</a>
                    {@render without()}
                {/snippet}
            </Band>
        {:else if shown === 'app'}
            <Band title="Where is your app?" {no} {dry}>
                <ChooseApp bind:picked {home} />
            </Band>
        {:else}
            <Band
                title="Nothing has started yet."
                {no}
                {dry}
                error={starting.error}
            >
                {#if planError}
                    <p class="wrong" role="alert">{stop(planError)}</p>
                    <div class="btns">
                        <a class="btn main" href="#/start/app">
                            Choose another app
                        </a>
                    </div>
                {:else}
                    <h2 class="sub">Its job</h2>
                    <div role="radiogroup" aria-label="Its job">
                        {#each JOBS as job (job.id)}
                            <label class="row1 radio">
                                <input
                                    type="radio"
                                    name="job"
                                    value={job.id}
                                    disabled={starting.busy}
                                    bind:group={picked.focus}
                                />
                                <span>{job.name}<small>{job.line}</small></span>
                            </label>
                        {/each}
                    </div>
                    <h2 class="sub">First, on {picked.name}</h2>
                    <div class="plan">
                        {#if !plan && slow}
                            <p role="status">
                                Looking at {picked.name} to write this list. It can
                                take a minute.
                            </p>
                        {/if}
                        <ol>
                            {#each plan?.sentences ?? [] as { sentence } (sentence)}
                                <li>{sentence}</li>
                            {/each}
                        </ol>
                    </div>
                    <p>
                        It repairs by itself. New things, payments and personal
                        details always wait for your yes.
                    </p>
                    <p>
                        {plan && plan.mostADay > 0 ?
                            `It makes ${plan.mostADay} changes a day at most, besides what you ask for.`
                        :   ''}
                        {plan?.waits ? plan.waits
                        : ai.connected ? limitLine(ai)
                        : `${engineName(ai)} is not connected yet, so only what needs no AI is done.`}
                    </p>
                    <label class="rule">
                        <span>
                            Something it must never do? Only if you like
                        </span>
                        <input
                            class="field"
                            autocomplete="off"
                            maxlength="300"
                            bind:value={picked.rule}
                        />
                    </label>
                    <div class="btns">
                        <button
                            class="btn main"
                            disabled={starting.busy || !plan}
                            onclick={start}
                        >
                            Start looking after {picked.name}
                        </button>
                    </div>
                {/if}
            </Band>
        {/if}
    </Page>
</main>

<style>
    .plan {
        min-height: 12rem;
    }
    .plan li {
        padding: 13px 0 10px;
        border-top: 1.5px solid var(--ink);
        font-size: 1.25rem;
        line-height: 1.25;
    }
    .rule {
        display: block;
        margin-top: 22px;
    }
    [role='radiogroup'],
    .plan,
    .rule {
        max-width: 680px;
    }
</style>
