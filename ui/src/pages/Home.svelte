<script lang="ts">
    import type { Home } from '../../../src/api/product.ts'
    import { post } from '../lib/api.ts'
    import { headline, outage, visit } from '../lib/headline.ts'
    import { openSheet, router } from '../lib/router.svelte.ts'
    import { Action, putHome, store } from '../lib/store.svelte.ts'
    import { needing, stop } from '../lib/words.ts'
    import Command from '../parts/Command.svelte'
    import Done from '../parts/Done.svelte'
    import How from '../parts/How.svelte'
    import Need from '../parts/Need.svelte'
    import Sheet from '../parts/Sheet.svelte'
    import Win from '../parts/Win.svelte'

    let { home }: { home: Home } = $props()

    let said = $derived(
        store.lost ?
            outage(store.lost, store.answeredAt, store.now)
        :   headline(home, store.now),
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
    let next = $derived(
        needs.length < 2 ?
            null
        :   {
                label:
                    index < needs.length - 1 ? 'Next one'
                    : needs.length === 2 ? 'Previous'
                    : 'First one',
                go: () =>
                    (shown =
                        needs[(index + 1) % needs.length]?.changeId ?? null),
            },
    )
    const nameOf = (id: string): string =>
        home.apps.find((app) => app.id === id)?.name ?? id
    let size = $derived(
        home.apps.length === 1 ? 'one'
        : home.apps.length <= 4 ? 'few'
        : home.apps.length <= 9 ? 'some'
        : 'many',
    )
    const resume = new Action()
    let calls = $derived(
        !store.lost
            && (needs.length > 0
                || (!said.command && home.status.stoppedBecause !== 'blocked')),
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
        <p class="q">
            {said.line ?? ''}
            {#if !said.command}{@render since()}{/if}
        </p>
        {#if said.command}
            <Command command={said.command} />
            {@render since()}
        {/if}
        {#if said.resume}
            <button
                class="btn solid"
                disabled={resume.busy}
                onclick={() =>
                    resume.run(async () =>
                        putHome(
                            await post<'/api/home/resume'>(
                                '/api/home/resume',
                                null,
                            ),
                        ),
                    )}
            >
                Resume
            </button>
            {#if resume.error}
                <p class="wrong" role="alert">{stop(resume.error)}</p>
            {/if}
        {/if}
    </div>
    <section class="wall {size}" aria-label="Your apps">
        {#each home.apps as app (app.id)}
            <Win {app} needs={store.needs(app.id)} many={size === 'many'} />
        {/each}
        <div class="more">
            <a class="lnk" href="#/start/app">Add an app</a>
            <button class="lnk" onclick={() => openSheet('how')}>
                How it works
            </button>
        </div>
    </section>
    {#if need && !store.lost}
        <section class="dock" aria-label="Needs you">
            {#key need.changeId}
                <Need {need} name={nameOf(need.projectId)} {next} />
            {/key}
        </section>
    {/if}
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
