<script lang="ts">
    import type { AttentionRow } from '../../../../src/api/types.ts'
    import { performGroup } from '../actions.ts'
    import { store } from '../store.svelte.ts'
    import { pendingLine } from '../words.ts'
    import Button from './Button.svelte'

    let { row }: { row: AttentionRow } = $props()
    const pending = $derived(
        row.intent ? pendingLine(row.intent, false, store.inbox?.daemon) : '',
    )
</script>

<li class="row" data-attention={row.key}>
    <a
        class="open"
        href="#/f/{row.findingIds[0]}"
        data-row
        data-id={row.findingIds[0]}
    >
        <span class="app mono">{row.appId}</span>
        <span class="body">
            <span class="what">
                {row.title}
                <span class="sev" class:crit={row.severity === 'critical'}>
                    {row.severity}{row.tier === 'prod' ?
                        ', production app'
                    :   ''}
                </span>
            </span>
            {#if row.intent}<span class="pending">{pending}</span>{/if}
        </span>
    </a>
    <div class="btns">
        {#if row.fixable}
            <Button
                small
                variant="main"
                onclick={() => performGroup(row, 'fix')}
            >
                Fix now
            </Button>
        {/if}
        <Button small onclick={() => performGroup(row, 'dismiss')}>
            Dismiss
        </Button>
    </div>
</li>

<style>
    .row {
        display: grid;
        gap: 6px;
        padding: 14px 0;
        border-bottom: 1px solid var(--rule);
    }
    .open {
        display: block;
        min-height: 44px;
    }
    .app {
        color: var(--ink2);
        display: block;
    }
    .body,
    .what {
        display: block;
    }
    .what {
        font-weight: 500;
        text-wrap: pretty;
        overflow-wrap: anywhere;
    }
    .sev {
        display: block;
        font-weight: 400;
        font-size: 0.8125rem;
        color: var(--ink2);
    }
    .crit {
        color: var(--bad);
        font-weight: 600;
    }
    .pending {
        display: block;
        margin-top: 4px;
        color: var(--wait);
        font-size: 0.8125rem;
        font-weight: 600;
    }
    .btns {
        display: flex;
        gap: 8px;
    }
    .btns :global(button) {
        min-height: 44px;
    }
    @media (hover: hover) {
        .row:hover {
            background: var(--raise);
        }
    }
    @media (min-width: 900px) {
        .row {
            grid-template-columns: minmax(0, 1fr) auto;
            gap: 0 24px;
            align-items: start;
            padding: 10px 0;
        }
        .open {
            min-height: 0;
            display: grid;
            grid-template-columns: 150px minmax(0, 1fr);
            gap: 0 24px;
        }
        .app {
            padding-top: 2px;
        }
        .btns :global(button) {
            min-height: 36px;
        }
    }
</style>
