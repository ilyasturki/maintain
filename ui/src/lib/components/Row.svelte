<script lang="ts">
    import type { InboxItem } from '../../../../src/api/types.ts'
    import { perform } from '../actions.ts'
    import { IDEA_PENDING, INTENT_PENDING, proofChips } from '../words.ts'
    import Button from './Button.svelte'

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
            ((item.idea ? IDEA_PENDING[item.intent] : null)
                ?? INTENT_PENDING[item.intent])
        :   '',
    )

    async function run(action: 'approve' | 'reject' | 'cancel-intent') {
        await perform(item, action, { after: () => onsettled?.(item.id) })
    }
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
            {:else if item.proofs.length > 0}
                <span class="proofs mono">
                    {#each proofChips(item.proofs) as chip (chip.text)}
                        <span class:n={!chip.ok}>{chip.text}</span>
                    {/each}
                </span>
            {/if}
        </span>
    </a>
    {#if item.state === 'proposed' || build}
        <div class="btns">
            {#if item.intent}
                <Button small onclick={() => run('cancel-intent')}>
                    Cancel
                </Button>
            {:else if decide}
                <Button small onclick={() => run('reject')}>Reject</Button>
                <Button small variant="main" onclick={() => run('approve')}>
                    {build ? 'Approve and build' : 'Approve and merge'}
                </Button>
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
    .proofs {
        display: flex;
        flex-wrap: wrap;
        gap: 2px 14px;
        margin-top: 4px;
        color: var(--ink2);
    }
    .proofs span::before {
        content: '';
        display: inline-block;
        width: 0.5em;
        height: 0.5em;
        margin-right: 6px;
        background: var(--pass);
        border-radius: 1px;
    }
    .proofs span.n::before {
        background: var(--wait);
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
            gap: 0 24px;
            align-items: start;
            padding: 10px 0;
            min-height: 0;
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
        .btns {
            display: flex;
            gap: 8px;
        }
    }
</style>
