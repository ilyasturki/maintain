<script lang="ts">
    import type { NeedsYou } from '../../../src/api/product.ts'
    import { on, post } from '../lib/api.ts'
    import { Action, reload } from '../lib/store.svelte.ts'
    import { stop } from '../lib/words.ts'

    type Props = {
        need: NeedsYou
        name: string
        named?: boolean
        bare?: boolean
        wide?: boolean
        next?: { label: string; go(): void } | null
    }
    let {
        need,
        name,
        named = true,
        bare = false,
        wide = false,
        next = null,
    }: Props = $props()

    const act = new Action()
    let options = $derived(need.question?.options ?? [])
    let short = $derived(
        options.length > 0
            && options.length <= 2
            && options.join('').length <= 32,
    )
    const answer = (text: string) =>
        act.run(async () => {
            await post<'/api/changes/:id/answer'>(
                `/api/changes/${on(need.changeId)}/answer`,
                { questionId: need.question?.id ?? 0, answer: text },
            )
            await reload()
        })
    const idea = (verb: 'accept' | 'refuse') =>
        act.run(async () => {
            const path = `/api/changes/${on(need.changeId)}/${verb}` as const
            if (verb === 'accept')
                await post<'/api/changes/:id/accept'>(path as never, null)
            else await post<'/api/changes/:id/refuse'>(path as never, {})
            await reload()
        })
</script>

<div class="box" class:wide>
    <p>
        {#if named}<b>{name}:</b>{/if}
        {#if need.type === 'question'}
            {stop(need.question?.text ?? need.what)}
        {:else if need.type === 'ready'}
            {stop(need.what)}
            {need.failure ? stop(need.failure.sentence)
            : need.checked ? 'Checked, ready for your yes.'
            : 'Ready for your yes.'}
        {:else if need.type === 'idea'}
            {stop(need.what)}
            {need.noticed ?
                bare ? ''
                :   'Seen on the way, waiting for your yes.'
            : bare ? stop(need.why)
            : 'An idea, waiting for your yes.'}
        {:else}
            {stop(need.what)}
            {stop(need.failure?.sentence ?? 'It did not work')}
        {/if}
    </p>
    <div class="row">
        {#if need.type === 'question' && short}
            {#each options as option (option)}
                <button
                    class="btn call"
                    disabled={act.busy}
                    onclick={() => answer(option)}
                >
                    {option}
                </button>
            {/each}
        {:else if need.type === 'idea'}
            <button
                class="btn call"
                disabled={act.busy}
                onclick={() => idea('accept')}
            >
                {need.noticed ? 'Repair it' : 'Accept'}
            </button>
            <button
                class="btn"
                disabled={act.busy}
                onclick={() => idea('refuse')}
            >
                No
            </button>
        {:else}
            <a class="btn call" href="#/changes/{on(need.changeId)}">
                {need.type === 'question' ? 'Answer'
                : need.type === 'ready' ? 'Look and decide'
                : 'See what to do'}
            </a>
        {/if}
        {#if next}
            <button class="later" onclick={next.go}>{next.label}</button>
        {/if}
    </div>
    {#if act.error}<p class="wrong" role="alert">{stop(act.error)}</p>{/if}
</div>

<style>
    .box {
        display: grid;
        gap: 10px;
    }
    p {
        text-wrap: pretty;
        display: -webkit-box;
        -webkit-line-clamp: 5;
        line-clamp: 5;
        -webkit-box-orient: vertical;
        overflow: hidden;
    }
    .btn {
        min-height: 44px;
    }
    .wide .row > a {
        flex: 1;
    }
    .later {
        margin-left: auto;
        min-height: 44px;
        color: var(--ink-2);
        font-size: 0.8125rem;
        padding: 0 4px;
    }
    @media (hover: hover) {
        .later:hover {
            color: var(--ink);
        }
    }
</style>
