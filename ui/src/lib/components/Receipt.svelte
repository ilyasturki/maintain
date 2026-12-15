<script lang="ts">
    import type { Proof } from '../../../../src/api/types.ts'
    import { duration } from '../words.ts'
    import Icon from './Icon.svelte'

    let { proofs }: { proofs: Proof[] } = $props()
</script>

<ul class="led">
    {#each proofs as proof (proof.name)}
        <li>
            <span class="k">{proof.name}</span>
            <span class="v" class:red={!proof.ok}>
                <Icon
                    name={proof.level ? 'dash'
                    : proof.ok ? 'check'
                    : 'cross'}
                />
                {#if proof.level === 'not-run'}
                    not run{proof.detail ? `: ${proof.detail}` : ''}
                {:else if proof.level === 'amber'}
                    flagged: {proof.detail}
                {:else}
                    {proof.ok ? proof.detail || 'pass' : 'failed'}
                {/if}
                <span class="time">{duration(proof.durationMs)}</span>
            </span>
            {#if !proof.ok && !proof.level && proof.detail}
                <pre class="detail mono">{proof.detail}</pre>
            {/if}
        </li>
    {/each}
</ul>

<style>
    .led {
        list-style: none;
        padding: 0;
    }
    li {
        display: flex;
        flex-wrap: wrap;
        align-items: baseline;
        gap: 8px;
        padding: 8px 0;
        min-height: 36px;
    }
    li::after {
        content: '';
        order: 1;
        flex: 1;
        border-bottom: 1px dotted var(--ink3);
        transform: translateY(-3px);
        min-width: 12px;
    }
    .k {
        order: 0;
        min-width: 0;
        overflow-wrap: anywhere;
    }
    .v {
        order: 2;
        white-space: nowrap;
        text-align: right;
        font-family: var(--mono);
        font-size: 0.8125rem;
        display: flex;
        align-items: center;
        gap: 6px;
        font-variant-numeric: tabular-nums;
        color: var(--ink);
    }
    .v :global(svg) {
        color: var(--pass);
    }
    .red,
    .red :global(svg) {
        color: var(--bad);
    }
    .time {
        color: var(--ink3);
        min-width: 4.5ch;
    }
    .detail {
        order: 3;
        flex-basis: 100%;
        white-space: pre-wrap;
        overflow-wrap: anywhere;
        background: var(--bad-bg);
        color: var(--bad);
        padding: 8px 10px;
        border-radius: 4px;
        margin-top: 2px;
        max-height: 14rem;
        overflow: auto;
    }
    @media (max-width: 899px) {
        .time {
            display: none;
        }
    }
</style>
