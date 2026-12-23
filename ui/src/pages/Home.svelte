<script lang="ts">
    import type { Home } from '../../../src/api/product.ts'
    import { outage, visit } from '../lib/headline.ts'
    import { openSheet, router } from '../lib/router.svelte.ts'
    import { store } from '../lib/store.svelte.ts'
    import { needing } from '../lib/words.ts'
    import Command from '../parts/Command.svelte'
    import Done from '../parts/Done.svelte'
    import How from '../parts/How.svelte'
    import Need from '../parts/Need.svelte'
    import Resume from '../parts/Resume.svelte'
    import Sheet from '../parts/Sheet.svelte'
    import Together from '../parts/Together.svelte'
    import Win from '../parts/Win.svelte'

    let { home }: { home: Home } = $props()

    let said = $derived(
        store.lost ?
            outage(store.lost, store.answeredAt, store.now, home.startWith)
        :   home.status,
    )
    let needs = $derived(home.needsYou)
    let shown = $state<string | null>(null)
    let index = $derived(
        Math.max(
            0,
            needs.findIndex((need) => need.changeId === shown),
        ),
    )
    let need = $derived(needs[index])
    const turn = (by: number): void => {
        shown =
            needs[(index + by + needs.length) % needs.length]?.changeId ?? null
    }
    const nameOf = (id: string): string =>
        home.apps.find((app) => app.id === id)?.name ?? id
    let size = $derived(
        home.apps.length === 1 ? 'one'
        : home.apps.length <= 4 ? 'few'
        : home.apps.length <= 9 ? 'some'
        : 'many',
    )
    let calls = $derived(
        !store.lost
            && (needs.length > 0
                || (!said.command
                    && !home.status.folderGone
                    && home.status.stoppedBecause !== 'blocked')),
    )
</script>

{#snippet since()}
    {#if home.done.length > 0}
        <button class="lnk" onclick={() => openSheet('since')}>
            {visit(home.doneSince, store.now)}
        </button>
    {/if}
{/snippet}

<main>
    <div class="say">
        <h1 tabindex="-1" aria-live="polite">
            {said.head}{#if calls}<br />{needing(needs.length)}{/if}
        </h1>
        {#if said.line}<p class="q">{said.line}</p>{/if}
        {#if said.command}<Command command={said.command} />{/if}
        {@render since()}
        {#if !store.lost && home.status.running && home.status.paused}<Resume
            />{/if}
    </div>
    {#if need && !store.lost}
        <section class="dock" aria-label="Needs you">
            {#key need.changeId}
                <Need {need} name={nameOf(need.projectId)} />
            {/key}
            {#if needs.length > 1}
                <div class="turn small q">
                    <button onclick={() => turn(-1)}>Previous</button>
                    <span>{index + 1} of {needs.length}</span>
                    <button onclick={() => turn(1)}>Next</button>
                </div>
            {/if}
        </section>
    {/if}
    <section class="wall {size}" aria-label="Your apps">
        {#each home.apps as app (app.id)}
            <Win
                {app}
                needs={store.needs(app.id)}
                many={size === 'many'}
                alone={size === 'one'}
            />
        {/each}
        <div class="more">
            <a class="lnk" href="#/start/app">Add an app</a>
            <button class="lnk" onclick={() => openSheet('how')}>
                How it works
            </button>
        </div>
    </section>
</main>

{#if router.route.open === 'since'}
    <Sheet title={visit(home.doneSince, store.now)}>
        <ul>
            {#each home.done as change (change.id)}
                <Done {change} name={nameOf(change.projectId)} />
            {/each}
        </ul>
        {#if home.done.length === 0}<p class="q">Nothing new.</p>{/if}
    </Sheet>
{/if}

{#if router.route.open?.startsWith('same-')}
    <Together
        id={router.route.open.slice('same-'.length)}
        needs={home.needsYou}
    />
{/if}

{#if router.route.open === 'how'}
    <Sheet title="How it works">
        <How {home} />
    </Sheet>
{/if}

<style>
    main {
        padding: 12px 24px 0;
        display: grid;
        grid-template-columns: minmax(0, 1fr);
        grid-template-rows: auto 1fr auto;
        gap: 24px;
        min-height: calc(100dvh - 58px);
    }
    h1 {
        font-size: 1.625rem;
        overflow-wrap: anywhere;
    }
    .say {
        display: grid;
        gap: 8px;
        align-content: start;
        justify-items: start;
    }
    .say :global(> div) {
        width: 100%;
    }
    .wall {
        display: grid;
        gap: 18px 16px;
        grid-template-columns: repeat(2, minmax(0, 1fr));
        align-content: start;
        padding-bottom: 24px;
    }
    @media (max-width: 999px) {
        .dock {
            order: 1;
        }
    }
    .one {
        grid-template-columns: minmax(0, 1fr);
    }
    .many {
        grid-template-columns: repeat(3, minmax(0, 1fr));
        gap: 24px 12px;
        --gap: 4px;
    }
    .more {
        grid-column: 1/-1;
        display: flex;
        gap: 24px;
    }
    .more > * {
        font-size: 0.8125rem;
        min-height: 44px;
    }
    .dock {
        position: sticky;
        z-index: 5;
        bottom: 0;
        margin: 0 -24px;
        padding: 14px 24px calc(16px + env(safe-area-inset-bottom));
        background: var(--raised);
        box-shadow:
            0 -1px 0 var(--line),
            0 -10px 24px -18px oklch(0 0 0 / 0.4);
    }
    .turn {
        display: flex;
        align-items: center;
        gap: 20px;
        margin: 4px 0 -8px;
    }
    .turn button {
        min-height: 44px;
        min-width: 44px;
    }
    .turn button:active {
        color: var(--ink);
    }
    @media (hover: hover) {
        .turn button:hover {
            color: var(--ink);
        }
    }
    @media (max-height: 480px) {
        .dock {
            position: static;
        }
    }
    @media (min-width: 1000px) {
        h1 {
            font-size: 2.25rem;
        }
        main {
            grid-template-columns: 370px minmax(0, 1fr);
            grid-template-rows: auto 1fr;
            column-gap: 64px;
            row-gap: 44px;
            padding: 24px 48px;
            max-width: 1280px;
            margin: 0 auto;
        }
        .say {
            grid-column: 1;
            gap: 16px;
        }
        .dock {
            position: static;
            grid-column: 1;
            grid-row: 2;
            margin: 0;
            padding: 0;
            background: none;
            box-shadow: none;
            align-self: start;
        }
        .wall {
            grid-column: 2;
            grid-row: 1 / span 2;
            gap: 28px 30px;
            max-width: 640px;
            width: 100%;
            justify-self: end;
        }
        .one {
            max-width: 680px;
        }
        .some {
            grid-template-columns: repeat(3, minmax(0, 1fr));
            max-width: 800px;
        }
        .many {
            grid-template-columns: repeat(5, minmax(0, 1fr));
            gap: 28px 18px;
            max-width: 840px;
        }
    }
</style>
