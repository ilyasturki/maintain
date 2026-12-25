<script lang="ts">
    import type { NeedsYou } from '../../../src/api/product.ts'
    import { on, post } from '../lib/api.ts'
    import { openSheet } from '../lib/router.svelte.ts'
    import { Action, reload, sayYes } from '../lib/store.svelte.ts'
    import { stop } from '../lib/words.ts'

    type Props = {
        need: NeedsYou
        name: string
        named?: boolean
        bare?: boolean
        wide?: boolean
    }
    let {
        need,
        name,
        named = true,
        bare = false,
        wide = false,
    }: Props = $props()

    const act = new Action()
    let everywhere = $derived(need.same.length + 1)
    let apps = $derived(
        new Set([need, ...need.same].map(({ projectId }) => projectId)).size,
    )
    let others = $derived(apps - 1)
    const choose = () => openSheet(`same-${on(need.changeId)}`)
    let options = $derived(need.question?.options ?? [])
    let short = $derived(
        options.length > 0
            && options.length <= 2
            && options.join('').length <= 32,
    )
    // The button opens the page that says it all.
    let leads = $derived(
        named
            && !(need.type === 'question' && short)
            && need.type !== 'idea'
            && everywhere === 1,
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
    <p class:cut={!bare} class:leads>
        {#if named}<b>
                {apps > 1 ? `${apps} apps`
                : everywhere > 1 ? `${name}, ${everywhere} updates`
                : name}:
            </b>{/if}
        {#if need.type === 'question'}
            {stop(need.question?.text ?? need.what)}
        {:else if need.type === 'ready'}
            {stop(need.what)}
            {need.failure ? stop(need.failure.sentence)
            : need.madeAnew ? stop(need.why)
            : 'Ready for your yes.'}
        {:else if need.type === 'idea'}
            {stop(need.what)}
            {need.noticed ?
                bare ? ''
                :   'Seen while doing something else, so it waits for your yes.'
            :   stop(need.why)}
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
                class="btn {need.noticed && !bare ? 'call' : 'solid'}"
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
        {:else if everywhere > 1 && named}
            <button
                class="btn call"
                disabled={act.busy}
                onclick={() =>
                    act.run(() =>
                        sayYes(
                            [need, ...need.same].map(
                                ({ changeId }) => changeId,
                            ),
                        ),
                    )}
            >
                Yes to all {everywhere}
            </button>
            <button class="btn" onclick={choose}>Choose</button>
        {:else}
            <a
                class="btn {bare ? 'solid' : 'call'}"
                href="#/changes/{on(need.changeId)}"
            >
                {need.type === 'question' ? 'Answer'
                : need.type === 'ready' ? 'Look and decide'
                : 'See what to do'}
            </a>
        {/if}
    </div>
    {#if everywhere > 1 && !named}
        <button class="lnk" onclick={choose}>
            {#if others === 0}
                {everywhere - 1} more
                {everywhere === 2 ? 'update' : 'updates'} like it
            {:else}
                Ready on {others} other {others === 1 ? 'app' : 'apps'} too
            {/if}
        </button>
    {/if}
    {#if act.error}<p class="wrong" role="alert">{stop(act.error)}</p>{/if}
</div>

<style>
    .box {
        display: grid;
        gap: 10px;
    }
    p {
        text-wrap: pretty;
    }
    .cut {
        display: -webkit-box;
        -webkit-line-clamp: 5;
        line-clamp: 5;
        -webkit-box-orient: vertical;
        overflow: hidden;
    }
    @media (max-width: 999px) {
        .cut.leads {
            -webkit-line-clamp: 2;
            line-clamp: 2;
        }
    }
    .btn {
        min-height: 44px;
    }
    .wide .row > a {
        flex: 1;
    }
    .lnk {
        min-height: 44px;
        justify-self: start;
    }
</style>
