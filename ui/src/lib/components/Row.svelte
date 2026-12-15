<script lang="ts">
    import type { InboxItem } from '../../../../src/api/types.ts'
    import { approve, perform } from '../actions.ts'
    import { store } from '../store.svelte.ts'
    import { checksLine, pendingLine } from '../words.ts'
    import Button from './Button.svelte'
    import Checks from './Checks.svelte'

    let {
        item,
        onsettled,
    }: { item: InboxItem; onsettled?: (id: string) => void } = $props()

    const decide = $derived(
        (item.state === 'proposed' || (item.idea && item.state === 'open'))
            && !item.intent,
    )
    const build = $derived(item.idea && item.state === 'open')
    const pending = $derived(
        item.intent ?
            pendingLine(item.intent, item.idea, store.inbox?.daemon)
        :   '',
    )

    const settle = () => onsettled?.(item.id)
    const run = (action: 'reject' | 'cancel-intent') =>
        perform(item, action, { after: settle })
    const merge = () =>
        approve({ ...item, checks: checksLine(item.proofs) }, { after: settle })
</script>

<li class="row">
    <a
        class="open"
        href="#/f/{item.id}"
        data-row
        data-id={item.id}
        data-state={item.state}
        data-pending={item.intent ?? ''}
    >
        <span class="app mono">{item.appId}</span>
        <span class="body">
            <span class="what">
                {#if item.idea}<span class="kind">Idea</span>{/if}
                {item.title}
            </span>
            {#if item.intent}
                <span class="pending">{pending}</span>
            {/if}
        </span>
    </a>
    {#if !item.intent && item.proofs.length > 0}
        <div class="checks"><Checks proofs={item.proofs} /></div>
    {/if}
    {#if item.state === 'proposed' || build}
        <div class="btns">
            {#if item.intent}
                <Button small onclick={() => run('cancel-intent')}>
                    Cancel
                </Button>
            {:else if decide}
                <Button small onclick={() => run('reject')}>Reject</Button>
                {#if build}
                    <Button
                        small
                        variant="main"
                        onclick={() =>
                            perform(item, 'approve', { after: settle })}
                    >
                        Approve and build
                    </Button>
                {:else}
                    <Button small variant="main" onclick={merge}>
                        Approve and merge
                    </Button>
                {/if}
            {/if}
        </div>
    {/if}
</li>

<style>
    .row {
        display: grid;
        grid-template-columns: 1fr;
        gap: 4px;
        padding: 14px 0;
        border-bottom: 1px solid var(--rule);
        min-height: 44px;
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
    .kind {
        font-size: 0.75rem;
        font-weight: 600;
        color: var(--wait);
        margin-right: 6px;
        text-transform: uppercase;
        letter-spacing: 0.04em;
    }
    .pending {
        display: block;
        margin-top: 4px;
        color: var(--wait);
        font-size: 0.8125rem;
        font-weight: 600;
    }
    .btns {
        display: none;
    }
    @media (hover: hover) {
        .row:hover {
            background: var(--raise);
        }
    }
    @media (min-width: 900px) {
        .row {
            grid-template-columns: minmax(0, 1fr) auto;
            grid-template-areas: 'open btns' 'checks btns';
            gap: 0 24px;
            align-items: start;
            padding: 10px 0;
            min-height: 0;
        }
        .open {
            grid-area: open;
            min-height: 0;
            display: grid;
            grid-template-columns: 150px minmax(0, 1fr);
            gap: 0 24px;
        }
        .checks {
            grid-area: checks;
            padding-left: 174px;
        }
        .app {
            padding-top: 2px;
        }
        .btns {
            grid-area: btns;
            display: flex;
            gap: 8px;
        }
    }
</style>
