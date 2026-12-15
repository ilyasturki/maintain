<script lang="ts">
    import { confirmation } from '../confirm.svelte.ts'
    import { router } from '../router.svelte.ts'
    import { store } from '../store.svelte.ts'

    let open = $state(false)
    let root = $state<HTMLElement>()
    const failing = $derived(store.health?.filter((check) => !check.ok) ?? [])

    $effect(() => {
        void router.path
        void confirmation.open
        open = false
    })

    $effect(() => {
        if (!open) return
        const onPointer = (event: PointerEvent) => {
            if (!root?.contains(event.target as Node)) open = false
        }
        const onKey = (event: KeyboardEvent) => {
            if (event.key !== 'Escape') return
            event.stopPropagation()
            open = false
            root?.querySelector<HTMLElement>('button')?.focus()
        }
        document.addEventListener('pointerdown', onPointer, true)
        document.addEventListener('keydown', onKey, true)
        return () => {
            document.removeEventListener('pointerdown', onPointer, true)
            document.removeEventListener('keydown', onKey, true)
        }
    })
</script>

{#if failing.length > 0}
    <div class="health" bind:this={root}>
        <button
            type="button"
            class="mark"
            aria-expanded={open}
            onclick={() => (open = !open)}
        >
            {failing.length}
            {failing.length === 1 ? 'check' : 'checks'} failing
        </button>
        {#if open}
            <div class="panel" role="region" aria-label="Failing checks">
                {#each failing as check (check.id)}
                    <div class="check">
                        <b>{check.label}</b>
                        <span class="muted">{check.detail}</span>
                        {#if check.fix}
                            <span class="mono fix">{check.fix}</span>
                        {/if}
                    </div>
                {/each}
            </div>
        {/if}
    </div>
{/if}

<style>
    .mark {
        min-height: 44px;
        padding: 0 4px;
        color: var(--bad);
        font-size: 0.8125rem;
        font-weight: 600;
        text-decoration: underline;
        text-underline-offset: 3px;
        white-space: nowrap;
    }
    .panel {
        position: absolute;
        left: 0;
        right: 0;
        top: 100%;
        z-index: 10;
        max-width: 420px;
        margin-left: auto;
        background: var(--raise);
        border: 1px solid var(--ink);
        border-radius: 6px;
        padding: 8px 14px;
        max-height: 60dvh;
        overflow: auto;
    }
    .check {
        display: grid;
        gap: 2px;
        padding: 10px 0;
        border-bottom: 1px solid var(--rule);
        font-size: 0.875rem;
    }
    .check:last-child {
        border-bottom: 0;
    }
    .check b {
        color: var(--bad);
        overflow-wrap: anywhere;
    }
    .check span {
        overflow-wrap: anywhere;
    }
    @media (min-width: 900px) {
        .panel {
            left: auto;
            right: 0;
            width: 420px;
        }
    }
</style>
