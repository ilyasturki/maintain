<script lang="ts">
    import { store } from '../store.svelte.ts'
    import { timeOf } from '../words.ts'
</script>

{#if store.offline}
    <p class="banner" role="alert">
        The tool is not answering{store.lastOk ?
            `, what you see is from ${timeOf(store.lastOk)}`
        :   ''}. It tries again by itself.
    </p>
{/if}

<style>
    .banner {
        position: sticky;
        top: 0;
        z-index: 15;
        background: var(--bad-bg);
        color: var(--bad);
        border-bottom: 1px solid var(--bad);
        padding: 10px var(--gutter);
        font-weight: 600;
        text-wrap: balance;
    }
</style>
