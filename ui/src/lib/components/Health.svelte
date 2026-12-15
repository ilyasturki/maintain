<script lang="ts">
    import { store } from '../store.svelte.ts'

    let open = $state(false)
    const failing = $derived(store.health?.filter((check) => !check.ok) ?? [])
</script>

{#if failing.length > 0}
    <div class="health">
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
                {#each store.health ?? [] as check (check.name)}
                    <div class="check" class:bad={!check.ok}>
                        <b>{check.name}</b>
                        <span class="muted">
                            {check.ok ? 'fine' : check.detail}
                        </span>
                        {#if !check.ok && check.fix}
                            <span class="mono fix">{check.fix}</span>
                        {/if}
                    </div>
                {/each}
            </div>
        {/if}
    </div>
{/if}

<style>
    .health {
        position: relative;
    }
    .mark {
        min-height: 44px;
        padding: 0 4px;
        color: var(--bad);
        font-size: 0.8125rem;
        font-weight: 600;
        text-decoration: underline;
        text-underline-offset: 3px;
    }
    .panel {
        position: absolute;
        right: 0;
        top: 100%;
        z-index: 10;
        width: min(420px, calc(100vw - 2 * var(--gutter)));
        background: var(--raise);
        border: 1px solid var(--ink);
        border-radius: 6px;
        padding: 8px 14px;
        max-height: 70dvh;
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
    .bad b {
        color: var(--bad);
    }
    .fix {
        color: var(--ink);
        overflow-wrap: anywhere;
    }
</style>
