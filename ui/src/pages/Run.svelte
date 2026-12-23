<script lang="ts">
    import { on } from '../lib/api.ts'
    import { store } from '../lib/store.svelte.ts'
    import { count, engineName, lasting, moment } from '../lib/words.ts'
    import Back from '../parts/Back.svelte'

    let { id, run }: { id: string; run: string } = $props()

    let story = $derived(
        store.run?.changeId === id && String(store.run.id) === run ?
            store.run
        :   null,
    )
    // It writes with marks meant for a terminal; the words are what is read.
    const bare = (text: string): string =>
        text
            .replace(/^#+ +/gm, '')
            .replace(/\*\*|`/g, '')
            .replace(/^[-*] /gm, '– ')
    const lines = (code: string): string[] => code.split('\n')
</script>

{#if store.missing}
    <main class="page">
        <Back href="#/changes/{on(id)}" label="Its change" />
        <h1 tabindex="-1">{store.missing}.</h1>
    </main>
{:else if story}
    <main class="page">
        <Back href="#/changes/{on(id)}" label={story.what} />
        <div class="story">
            <h1 tabindex="-1">What {engineName(story)} did</h1>
            <p class="q small">
                {story.purpose}, {moment(story.startedAt, store.now)}{(
                    story.endedAt
                ) ?
                    `, ${lasting(story.startedAt, Date.parse(story.endedAt)).replace('just started', 'under a minute')}`
                :   ''}
            </p>
            {#if story.lines.length > 0}
                <ol>
                    {#each story.lines as line (line.id)}
                        <li class={line.kind}>
                            {#if line.kind === 'said'}
                                <p>{bare(line.text)}</p>
                            {:else}
                                <span>{line.text}</span>
                                {#if line.on && lines(line.on).length > 1}
                                    <details>
                                        <summary>
                                            {count(
                                                lines(line.on).length,
                                                'line',
                                            )} typed
                                        </summary>
                                        <code>{line.on}</code>
                                    </details>
                                {:else if line.on}
                                    <code>{line.on}</code>
                                {/if}
                            {/if}
                        </li>
                    {/each}
                </ol>
            {:else}
                <p>Nothing was kept of it.</p>
            {/if}
        </div>
    </main>
{/if}

<style>
    .story {
        max-width: 68ch;
        margin-top: 8px;
    }
    h1 {
        margin-bottom: 4px;
    }
    ol {
        list-style: none;
        margin-top: 28px;
        display: grid;
        gap: 6px;
    }
    .said {
        padding: 14px 0 10px;
        white-space: pre-line;
        overflow-wrap: anywhere;
    }
    .did {
        display: grid;
        font-size: 0.8125rem;
        line-height: 1.5;
        color: var(--ink-2);
    }
    code {
        font-size: 0.75rem;
        white-space: pre-wrap;
        overflow-wrap: anywhere;
    }
    summary {
        min-height: 44px;
        display: flex;
        align-items: center;
        cursor: pointer;
    }
    @media (hover: hover) {
        summary:hover {
            color: var(--ink);
        }
    }
    @media (min-width: 1000px) {
        .did {
            grid-template-columns: minmax(0, 1fr) minmax(0, 1.2fr);
            column-gap: 24px;
            align-items: baseline;
        }
    }
</style>
