<script lang="ts">
    import { onMount, tick } from 'svelte'
    import { BRAND } from '../../src/core/brand.ts'
    import { outage } from './lib/headline.ts'
    import { openSheet, replace, router, watch } from './lib/router.svelte.ts'
    import { follow, store } from './lib/store.svelte.ts'
    import { engineName, planName } from './lib/words.ts'
    import AppPage from './pages/App.svelte'
    import ChangePage from './pages/Change.svelte'
    import HomePage from './pages/Home.svelte'
    import RunPage from './pages/Run.svelte'
    import Start from './pages/Start.svelte'
    import AiSheet from './parts/AiSheet.svelte'
    import Command from './parts/Command.svelte'
    import Resume from './parts/Resume.svelte'

    onMount(() => {
        const stops = [follow(), watch()]
        const slow = setTimeout(() => (waited = true), 400)
        return () => {
            clearTimeout(slow)
            for (const stop of stops) stop()
        }
    })
    let waited = $state(false)

    let { route } = $derived(router)
    let home = $derived(store.home)
    let empty = $derived(home?.status.stoppedBecause === 'no-app')
    let waiting = $derived(home?.needsYou.length ?? 0)
    // What stops everything is said on every page; the first run asks for the sign-in itself.
    let stopped = $derived(
        home !== null
            && (home.status.dry
                || home.status.paused
                || !home.status.running
                || home.status.stoppedBecause === 'blocked'
                || (home.status.stoppedBecause === 'no-ai'
                    && route.page !== 'start')),
    )
    let notice = $derived(
        store.lost ?
            outage(
                store.lost,
                home ? store.answeredAt : null,
                store.now,
                home?.startWith,
            )
        : stopped && home ? home.status
        : null,
    )

    $effect(() => {
        if (empty && route.page === 'home')
            void tick().then(() => replace('#/start'))
    })

    const icon = (right: string): string =>
        `data:image/svg+xml,${encodeURIComponent(`<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 16 16'><rect width='16' height='16' rx='3' fill='#161d2b'/><rect x='3' y='4' width='4' height='8' fill='#eef1f4'/><rect x='9' y='4' width='4' height='8' fill='${right}'/></svg>`)}`
    let title = $derived(
        [
            waiting > 0 ? `(${waiting})` : '',
            route.page === 'app' ? `${store.card(route.id)?.name ?? ''} –`
            : route.page === 'change' && store.change?.id === route.id ?
                `${store.change.what} –`
            :   '',
            BRAND,
        ]
            .filter(Boolean)
            .join(' '),
    )
    $effect(() => {
        document.title = title
    })
    $effect(() => {
        const link = document.querySelector<HTMLLinkElement>('link[rel=icon]')
        if (link) link.href = icon(waiting > 0 ? '#f29d38' : '#eef1f4')
    })
</script>

<header class="top">
    <a class="brand" href="#/"><i></i>{BRAND}</a>
    {#if home}
        <button class="ai" onclick={() => openSheet('ai')}>
            {engineName(home.ai)}, {home.ai.connected ?
                planName(home.ai)
            :   'not connected'}
        </button>
    {/if}
</header>

{#if home}
    {#if notice && route.page !== 'home'}
        <div class="notice" role="status">
            <p><b>{notice.head}</b> {notice.line}</p>
            {#if notice.command}
                <Command command={notice.command} />
            {:else if !store.lost && home.status.running && home.status.paused}
                <Resume />
            {/if}
        </div>
    {/if}
    {#if route.page === 'app'}
        {#key route.id}<AppPage id={route.id} />{/key}
    {:else if route.page === 'change'}
        {#key route.id}<ChangePage id={route.id} />{/key}
    {:else if route.page === 'run'}
        <RunPage id={route.id} run={route.run} />
    {:else if route.page === 'start'}
        <Start step={route.id} {home} />
    {:else if !empty}
        <HomePage {home} />
    {/if}
    {#if route.open === 'ai'}<AiSheet {home} />{/if}
{:else if store.lost && notice}
    <main class="gate">
        <h1 tabindex="-1">{notice.head}</h1>
        <p class="q">{notice.line}</p>
        {#if notice.command}<Command command={notice.command} />{/if}
    </main>
{:else if waited}
    <main class="gate"><p class="q" role="status">Opening…</p></main>
{/if}

<style>
    .ai {
        font-size: 0.8125rem;
        color: var(--ink-2);
        min-height: 44px;
        padding: 0 0 0 8px;
        text-align: right;
    }
    .notice {
        display: grid;
        gap: 10px;
        margin: 8px 24px 4px;
        padding: 12px 0;
        border-block: 1px solid var(--line);
    }
    @media (hover: hover) {
        .ai:hover {
            color: var(--ink);
        }
    }
    @media (min-width: 1000px) {
        .notice {
            margin: 8px 48px 4px;
            grid-template-columns: minmax(0, 1fr) auto;
            align-items: center;
            gap: 24px;
        }
    }
</style>
