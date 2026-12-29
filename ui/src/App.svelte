<script lang="ts">
    import { onMount, tick } from 'svelte'
    import { BRAND } from '../../src/core/brand.ts'
    import { outage } from './lib/headline.ts'
    import { comeBack, lastApp, startWith } from './lib/kept.ts'
    import { replace, router, watch } from './lib/router.svelte.ts'
    import { follow, store, wantChange } from './lib/store.svelte.ts'
    import Screen from './pages/Screen.svelte'
    import Start from './pages/Start.svelte'
    import Command from './parts/Command.svelte'

    onMount(() => {
        history.scrollRestoration = 'manual'
        const stops = [follow(), watch()]
        const back = comeBack.take()
        if (back && route.page === 'home') replace(back)
        const slow = setTimeout(() => (waited = true), 400)
        return () => {
            clearTimeout(slow)
            for (const stop of stops) stop()
        }
    })
    let waited = $state(false)

    let { route } = $derived(router)
    let home = $derived(store.home)
    let apps = $derived(home?.apps ?? [])
    let change = $derived(
        ['change', 'run'].includes(route.page) ? route.id : null,
    )
    $effect(() => (change ? wantChange(change) : undefined))

    // Where the person was, else the app that asks, else the first. A paused
    // app left behind gives way to the one that asks.
    let onScreen: string | null = null
    let usual = $derived.by(() => {
        const awake = (id: string | null) =>
            apps.some((app) => app.id === id && app.state !== 'paused')
        const asks = home?.needsYou.find((need) =>
            awake(need.projectId),
        )?.projectId
        const last = lastApp()
        const left = last !== onScreen && !awake(last)
        return (
            [left && asks ? asks : last, asks, apps[0]?.id].find((id) =>
                apps.some((app) => app.id === id),
            ) ?? null
        )
    })
    let at = $derived(
        change ? (store.changes[change]?.projectId ?? null)
        : route.page === 'app' ? route.id
        : usual,
    )
    let known = $derived(apps.find((app) => app.id === at) ?? null)
    $effect(() => {
        onScreen = at
    })
    let nowhere = $derived(
        home === null || route.page === 'start' ? null
        : change ? (store.missing[change] ?? null)
        : route.page === 'app' && !known ? 'This app is not here any more'
        : null,
    )

    let empty = $derived(home !== null && apps.length === 0)
    $effect(() => {
        if (empty && route.page !== 'start')
            void tick().then(() => replace('#/start'))
    })

    let before = -1
    const side = (id: string): -1 | 0 | 1 => {
        const next = apps.findIndex((app) => app.id === id)
        const was = before
        before = next
        return (
            was === -1 || was === next ? 0
            : next > was ? 1
            : -1
        )
    }

    let waiting = $derived(home?.needsYou.length ?? 0)
    $effect(() => {
        document.title = [
            waiting > 0 ? `(${waiting})` : '',
            known && route.page !== 'start' ? `${known.name} –` : '',
            BRAND,
        ]
            .filter(Boolean)
            .join(' ')
    })
    const icon = (ground: string): string =>
        `data:image/svg+xml,${encodeURIComponent(`<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 16 16'><rect width='16' height='16' rx='3' fill='${ground}'/><path fill='#1f1a04' d='M3 3h10v4H3zM3 10h10v3H3z'/></svg>`)}`
    $effect(() => {
        const link = document.querySelector<HTMLLinkElement>('link[rel=icon]')
        if (link) link.href = icon(waiting > 0 ? '#ffdf4a' : '#d9d6cb')
    })

    let gone = $derived(
        store.lost && !home ?
            outage(store.lost, null, store.now, startWith())
        :   null,
    )
</script>

{#if home && route.page === 'start'}
    <Start step={route.id} {home} />
{:else if nowhere}
    <main class="gate">
        <h1 tabindex="-1">{nowhere}.</h1>
        <a class="btn main" href="#/">Back to your apps</a>
    </main>
{:else if home && known}
    {#key known.id}
        <Screen
            {home}
            id={known.id}
            asked={change}
            run={route.run}
            open={route.open}
            from={side(known.id)}
        />
    {/key}
{:else if gone}
    <main class="gate">
        <h1 tabindex="-1">{gone.head}</h1>
        <p>{gone.line}</p>
        {#if gone.command}<Command command={gone.command} />{/if}
    </main>
{:else if waited}
    <main class="gate"><p role="status">Opening…</p></main>
{/if}
