<script lang="ts">
    import type { NeedsYou } from '../../../src/api/product.ts'
    import { on } from '../lib/api.ts'
    import { Action, sayYes, store } from '../lib/store.svelte.ts'
    import { stop } from '../lib/words.ts'

    type Props = { id: string; needs: NeedsYou[]; close: () => void }
    let { id, needs, close }: Props = $props()

    const act = new Action()
    let left = $state<string[]>([])
    let need = $derived(
        needs.find((each) =>
            [each, ...each.same].some(({ changeId }) => changeId === id),
        ),
    )
    let rows = $derived(
        (need ? [need, ...need.same] : [])
            .map((each) => ({
                ...each,
                name: store.card(each.projectId)?.name ?? each.projectId,
            }))
            .toSorted((a, b) => a.name.localeCompare(b.name)),
    )
    let chosen = $derived(
        rows.filter(({ changeId }) => !left.includes(changeId)),
    )
    const flip = (changeId: string): void => {
        left =
            left.includes(changeId) ?
                left.filter((each) => each !== changeId)
            :   [...left, changeId]
    }
    const yes = (event: SubmitEvent) => {
        event.preventDefault()
        void act.run(async () => {
            await sayYes(chosen)
            close()
        })
    }
</script>

<h1 id="sheet-title" class="big" tabindex="-1">
    {need ? stop(need.what) : 'This was already answered.'}
</h1>
{#if need}
    <div class="say"><p>Untick what to leave as it is.</p></div>
    <form onsubmit={yes}>
        {#each rows as { changeId, name, versions } (changeId)}
            <div class="line">
                <label class="row1 radio">
                    <input
                        type="checkbox"
                        checked={!left.includes(changeId)}
                        onchange={() => flip(changeId)}
                    />
                    <span>
                        {name}{#if versions}<small>{versions}</small>{/if}
                    </span>
                </label>
                <a
                    class="tap"
                    href="#/changes/{on(changeId)}"
                    aria-label="Look at it on {name}"
                >
                    Look
                </a>
            </div>
        {/each}
        <div class="btns">
            <button
                class="btn main"
                disabled={act.busy
                    || chosen.length === 0
                    || store.lost !== null}
            >
                {chosen.length === 0 ? 'Choose one' : `Update ${chosen.length}`}
            </button>
        </div>
        {#if act.error}<p class="wrong" role="alert">{stop(act.error)}</p>{/if}
    </form>
{/if}

<style>
    form {
        margin-top: 16px;
    }
    .line {
        display: grid;
        grid-template-columns: 1fr auto;
        align-items: center;
        gap: 16px;
        border-top: 1.5px solid var(--ink);
    }
    .line .row1 {
        border: 0;
    }
    .line .tap {
        margin: 0;
        padding: 12px 0;
    }
</style>
