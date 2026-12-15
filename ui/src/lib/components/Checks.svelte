<script lang="ts">
    import type { Proof } from '../../../../src/api/types.ts'
    import { checkItems, checksLine } from '../words.ts'
    import Icon from './Icon.svelte'

    let {
        proofs,
        open = false,
        calm = false,
    }: { proofs: Proof[]; open?: boolean; calm?: boolean } = $props()
    const items = $derived(checkItems(proofs))
    const failing = $derived(proofs.filter((proof) => !proof.ok))
</script>

{#if proofs.length > 0}
    <details class="checks" {open}>
        <summary class:red={failing.length > 0 && !calm}>
            {checksLine(proofs)}
        </summary>
        <ul>
            {#each items as item, index (index)}
                <li class:red={!item.ok && !calm}>
                    <Icon name={item.ok ? 'check' : 'cross'} />
                    <span>{item.text}</span>
                </li>
            {/each}
        </ul>
        {#each failing as proof, index (index)}
            {#if proof.detail && !proof.level}
                <pre class="detail mono">{proof.detail}</pre>
            {/if}
        {/each}
    </details>
{/if}

<style>
    .checks {
        color: var(--ink2);
    }
    summary {
        cursor: pointer;
        min-height: 32px;
        display: inline-flex;
        align-items: center;
        font-size: 0.875rem;
        text-decoration: underline;
        text-underline-offset: 3px;
        text-decoration-color: var(--ink3);
    }
    summary.red {
        color: var(--bad);
    }
    ul {
        list-style: none;
        padding: 0;
        margin-top: 4px;
    }
    li {
        display: flex;
        gap: 8px;
        align-items: baseline;
        padding: 3px 0;
        font-size: 0.875rem;
        overflow-wrap: anywhere;
    }
    li :global(svg) {
        flex: none;
        color: var(--pass);
        transform: translateY(2px);
    }
    li.red,
    li.red :global(svg) {
        color: var(--bad);
    }
    .detail {
        white-space: pre-wrap;
        overflow-wrap: anywhere;
        background: var(--bad-bg);
        color: var(--bad);
        padding: 8px 10px;
        border-radius: 4px;
        margin-top: 4px;
        max-height: 14rem;
        overflow: auto;
    }
</style>
