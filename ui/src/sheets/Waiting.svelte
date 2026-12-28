<script lang="ts">
    import type { Home, NeedsYou } from '../../../src/api/product.ts'
    import { on } from '../lib/api.ts'
    import { openSheet } from '../lib/router.svelte.ts'
    import { count, waitsAs } from '../lib/words.ts'

    type Props = { home: Home; own: NeedsYou[] }
    let { home, own }: Props = $props()

    const ids = (need: NeedsYou): string[] =>
        [need, ...need.same].map(({ changeId }) => changeId)
    let here = $derived(new Set(own.flatMap(ids)))
    // An update alike on several apps is one row, and one yes.
    let safe = $derived(
        [...own, ...home.needsYou].filter(
            (need, i, all) =>
                need.same.length > 0
                && all.findIndex((each) => ids(each).includes(need.changeId))
                    === i,
        ),
    )
    let grouped = $derived(new Set(safe.flatMap(ids)))
    let rest = $derived(
        [
            ...own,
            ...home.needsYou.filter(({ changeId }) => !here.has(changeId)),
        ].filter(({ changeId }) => !grouped.has(changeId)),
    )
    let total = $derived(grouped.size + rest.length)
    const nameOf = (id: string): string =>
        home.apps.find((app) => app.id === id)?.name ?? id
    const where = (need: NeedsYou): string => {
        const names = new Set(
            [need, ...need.same].map((e) => nameOf(e.projectId)),
        )
        return names.size > 3 ? count(names.size, 'app') : [...names].join(', ')
    }
</script>

<h1 id="sheet-title" class="big" tabindex="-1">
    {total === 0 ?
        'Nothing waits for you.'
    :   `${count(total, 'thing')} ${total === 1 ? 'waits' : 'wait'} for you.`}
</h1>
{#if safe.length > 0}
    <h2 class="sub">Safe to answer together</h2>
    {#each safe as need (need.changeId)}
        <button
            class="row1 two"
            onclick={() => openSheet(`same-${need.changeId}`)}
        >
            <span><u>{need.what}</u><small>{where(need)}</small></span>
            <span>{need.same.length + 1}</span>
        </button>
    {/each}
{/if}
{#if rest.length > 0}
    <h2 class="sub">{safe.length > 0 ? 'One by one' : 'In this order'}</h2>
    {#each rest as need (need.changeId)}
        <a class="row1 one" href="#/changes/{on(need.changeId)}">
            <span>
                <u>{need.question?.text ?? need.what}</u>
                <small>
                    {home.apps.length > 1 ?
                        `${nameOf(need.projectId)}. `
                    :   ''}{waitsAs(need)}
                    {need.versions ?? ''}
                </small>
            </span>
        </a>
    {/each}
{/if}
