<script lang="ts">
    import type { ChangeSummary } from '../../../src/api/product.ts'
    import { on, post } from '../lib/api.ts'
    import { Action, reload, store } from '../lib/store.svelte.ts'
    import { ENDED, capital, moment, stop } from '../lib/words.ts'

    type Props = { change: ChangeSummary; name?: string | null }
    let { change, name = null }: Props = $props()

    const act = new Action()
    const undo = () =>
        act.run(async () => {
            await post<'/api/changes/:id/undo'>(
                `/api/changes/${on(change.id)}/undo`,
                {},
            )
            await reload()
        })
    const retry = () =>
        act.run(async () => {
            await post<'/api/changes/:id/retry'>(
                `/api/changes/${on(change.id)}/retry`,
                null,
            )
            await reload()
        })
    let when = $derived(capital(moment(change.at, store.now)))
</script>

<li class="item">
    <p class="small q">
        {name ? `${name}, ${moment(change.at, store.now)}` : when}
    </p>
    <a href="#/changes/{on(change.id)}">{change.what}</a>
    {#if change.failure}
        <p class="small q">
            {stop(change.failure.sentence)}
            {change.failure.retryAt || change.canUndo ?
                change.failure.next
            :   ''}
        </p>
    {:else if ENDED[change.state]}
        <p class="small q">{ENDED[change.state]}.</p>
    {/if}
    {#if change.canUndo && change.state !== 'undoing'}
        <button class="lnk" disabled={act.busy} onclick={undo}>Undo</button>
    {:else if change.state === 'refused'}
        <button class="lnk" disabled={act.busy} onclick={retry}>
            Bring it back
        </button>
    {/if}
    {#if act.error}<p class="wrong" role="alert">{stop(act.error)}</p>{/if}
</li>

<style>
    li {
        list-style: none;
    }
    a {
        text-wrap: pretty;
    }
    @media (max-width: 999px) {
        a {
            display: flex;
            align-items: center;
            min-height: 44px;
        }
    }
    @media (hover: hover) {
        a:hover {
            text-decoration: underline;
            text-underline-offset: 4px;
        }
    }
</style>
