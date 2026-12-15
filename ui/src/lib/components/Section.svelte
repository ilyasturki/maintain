<script lang="ts">
    import type { Snippet } from 'svelte'

    let {
        title,
        note = '',
        children,
    }: { title: string; note?: string; children: Snippet } = $props()
</script>

<section>
    <h2>
        {title}
        {#if note}<span>{note}</span>{/if}
    </h2>
    <ul class="list">{@render children()}</ul>
</section>

<style>
    h2 {
        font-size: 0.9375rem;
        font-weight: 600;
        display: flex;
        justify-content: space-between;
        align-items: baseline;
        padding: var(--s5) 0 var(--s2);
    }
    h2 span {
        font-weight: 400;
        color: var(--ink3);
        font-size: 0.8125rem;
    }
    .list {
        list-style: none;
        padding: 0;
        border-top: 1px solid var(--ink);
    }
</style>
