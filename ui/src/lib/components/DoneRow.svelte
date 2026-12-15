<script lang="ts">
    import type { InboxItem } from '../../../../src/api/types.ts'
    import { perform } from '../actions.ts'
    import { store } from '../store.svelte.ts'
    import { pendingLine } from '../words.ts'
    import Checks from './Checks.svelte'

    let { item }: { item: InboxItem } = $props()
</script>

<li class="row">
    <span class="app mono">{item.appId}</span>
    <span class="what">
        <a href="#/f/{item.id}" data-row data-id={item.id}>{item.title}</a>
        {#if item.intent}
            <span class="pending">
                {pendingLine(item.intent, false, store.inbox?.daemon)}
            </span>
        {/if}
        {#if item.proofs.length > 0}<Checks proofs={item.proofs} />{/if}
    </span>
    {#if item.intent}
        <button
            class="undo"
            type="button"
            onclick={() => perform(item, 'cancel-intent')}
        >
            Cancel
        </button>
    {:else}
        <button
            class="undo"
            type="button"
            onclick={() => perform(item, 'undo')}
        >
            Undo
        </button>
    {/if}
</li>

<style>
    .row {
        padding: 10px 0;
        color: var(--ink2);
        display: grid;
        grid-template-columns: 1fr auto;
        grid-template-areas: 'a u' 'w u';
        border-bottom: 1px solid var(--rule);
        min-height: 44px;
    }
    .app {
        grid-area: a;
    }
    .what {
        grid-area: w;
        overflow-wrap: anywhere;
    }
    .what a {
        display: inline-block;
        min-height: 24px;
    }
    .pending {
        display: block;
        color: var(--wait);
        font-size: 0.8125rem;
        font-weight: 600;
    }
    .undo {
        grid-area: u;
        align-self: center;
        min-height: 44px;
        min-width: 44px;
        display: inline-flex;
        align-items: center;
        justify-content: center;
        color: var(--ink);
        text-decoration: underline;
        text-underline-offset: 3px;
    }
    @media (hover: hover) {
        .row:hover {
            background: var(--raise);
        }
        .undo:hover {
            color: var(--pass);
        }
    }
    @media (min-width: 900px) {
        .row {
            grid-template-columns: 150px minmax(0, 1fr) auto;
            grid-template-areas: 'a w u';
            gap: 0 24px;
            align-items: center;
        }
        .undo {
            min-height: 36px;
        }
    }
</style>
