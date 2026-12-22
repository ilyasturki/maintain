<script lang="ts">
    import { BRAND } from '../../src/core/brand.ts'
    import { confirmation } from './lib/confirm.svelte.ts'
    import './tokens.css'
    import Confirm from './lib/components/Confirm.svelte'
    import Header from './lib/components/Header.svelte'
    import Offline from './lib/components/Offline.svelte'
    import Toast from './lib/components/Toast.svelte'
    import { router } from './lib/router.svelte.ts'
    import { startRefreshing, store } from './lib/store.svelte.ts'
    import Activity from './routes/Activity.svelte'
    import AppPage from './routes/AppPage.svelte'
    import Apps from './routes/Apps.svelte'
    import Finding from './routes/Finding.svelte'
    import Inbox from './routes/Inbox.svelte'

    $effect(startRefreshing)

    const route = $derived(router.route)
    const count = $derived(store.inbox?.count ?? 0)

    $effect(() => {
        document.title = count > 0 ? `(${count}) ${BRAND}` : BRAND
    })

    $effect(() => {
        void router.path
        scrollTo(0, 0)
    })

    function onkeydown(event: KeyboardEvent) {
        if (confirmation.open) return
        if (
            event.key !== 'Escape'
            || route.name === 'inbox'
            || route.name === 'finding'
        )
            return
        if ((event.target as HTMLElement).closest('input, textarea, select'))
            return
        location.hash = route.name === 'app' ? '#/apps' : '#/'
    }
</script>

<svelte:window {onkeydown} />

<Offline />
<div class="wrap">
    <Header />
    <main>
        {#if route.name === 'finding'}
            {#key route.id}<Finding id={route.id} />{/key}
        {:else if route.name === 'apps'}
            <Apps />
        {:else if route.name === 'app'}
            {#key route.id}<AppPage id={route.id} />{/key}
        {:else if route.name === 'activity'}
            <Activity />
        {:else}
            <Inbox />
        {/if}
    </main>
</div>
<Toast />
<Confirm />
