<script lang="ts">
    import type { NeedsYou } from '../../../src/api/product.ts'
    import { on } from '../lib/api.ts'
    import { closeSheet } from '../lib/router.svelte.ts'
    import { Action, sayYes, store } from '../lib/store.svelte.ts'
    import { stop } from '../lib/words.ts'
    import Sheet from './Sheet.svelte'

    type Props = { id: string; needs: NeedsYou[] }
    let { id, needs }: Props = $props()

    const act = new Action()
    let left = $state<string[]>([])
    let need = $derived(
        needs.find(
            (each) =>
                each.changeId === id
                || each.same.some(({ changeId }) => changeId === id),
        ),
    )
    let apps = $derived(
        need ?
            [need, ...need.same]
                .map(({ projectId, changeId, made }) => ({
                    changeId,
                    made,
                    projectId,
                    name: store.card(projectId)?.name ?? projectId,
                }))
                .toSorted((a, b) => a.name.localeCompare(b.name))
        :   [],
    )
    let chosen = $derived(
        apps
            .map(({ changeId }) => changeId)
            .filter((each) => !left.includes(each)),
    )
    const appsOf = (rows: typeof apps): number =>
        new Set(rows.map(({ projectId }) => projectId)).size
    let shared = $derived(appsOf(apps) < apps.length)
    let onApps = $derived(
        appsOf(apps.filter(({ changeId }) => chosen.includes(changeId))),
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
            await sayYes(
                apps.filter(({ changeId }) => chosen.includes(changeId)),
            )
            closeSheet()
        })
    }
</script>

<Sheet title={need?.what ?? 'Already decided'}>
    {#if need}
        <form onsubmit={yes}>
            <p class="q">
                {shared ?
                    'Untick what to leave as it is.'
                :   'Untick the apps to leave as they are.'}
            </p>
            <ul>
                {#each apps as { changeId, name } (changeId)}
                    <li>
                        <label>
                            <input
                                type="checkbox"
                                checked={!left.includes(changeId)}
                                onchange={() => flip(changeId)}
                            />
                            <span>{name}</span>
                        </label>
                        <a
                            class="lnk"
                            href="#/changes/{on(changeId)}"
                            aria-label="Look at it on {name}"
                        >
                            Look
                        </a>
                    </li>
                {/each}
            </ul>
            <div class="yes">
                <button
                    class="btn call"
                    disabled={act.busy || chosen.length === 0}
                >
                    {chosen.length === 0 ? 'Choose an app'
                    : onApps < chosen.length ?
                        `Put ${chosen.length} updates online`
                    : chosen.length === 1 ? 'Put it online on 1 app'
                    : `Put it online on ${chosen.length} apps`}
                </button>
                {#if act.error}
                    <p class="wrong" role="alert">{stop(act.error)}</p>
                {/if}
            </div>
        </form>
    {:else}
        <p class="q">Nothing is left to choose here.</p>
    {/if}
</Sheet>

<style>
    ul {
        list-style: none;
        margin-top: 12px;
    }
    li {
        display: flex;
        align-items: center;
        gap: 16px;
        border-top: 1px solid var(--line);
    }
    label {
        flex: 1;
        min-width: 0;
        min-height: 48px;
        display: flex;
        align-items: center;
        gap: 12px;
        cursor: pointer;
        overflow-wrap: anywhere;
    }
    input {
        width: 18px;
        height: 18px;
        flex: none;
        accent-color: var(--ink);
    }
    li .lnk {
        min-width: 44px;
        justify-content: end;
    }
    .yes {
        position: sticky;
        bottom: 0;
        display: grid;
        gap: 10px;
        padding: 14px 0 4px;
        border-top: 1px solid var(--line);
        background: var(--raised);
    }
</style>
