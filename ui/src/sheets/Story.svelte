<script lang="ts">
    import { on } from '../lib/api.ts'
    import { runKey, store, wantRun } from '../lib/store.svelte.ts'
    import { count, engineName, lasting, moment, stop } from '../lib/words.ts'

    let { id, run }: { id: string; run: string } = $props()

    $effect(() => wantRun(id, run))
    let missing = $derived(store.missing[runKey(id, run)])
    let story = $derived(store.runs[runKey(id, run)] ?? null)
    // It writes with marks meant for a terminal; the words are what is read.
    const bare = (text: string): string =>
        text
            .replace(/^#+ +/gm, '')
            .replace(/\*\*|`/g, '')
            .replace(/^[-*] /gm, '– ')
    const lines = (code: string): string[] => code.split('\n')
</script>

{#if story}
    <h1 id="sheet-title" class="big" tabindex="-1">
        What {engineName(story)} did
    </h1>
    <div class="say">
        <p>
            <a class="tap" href="#/changes/{on(id)}">{story.what}</a>
        </p>
        <p>
            {story.purpose}, {moment(story.startedAt, store.now)}{(
                story.endedAt
            ) ?
                `, ${lasting(story.startedAt, Date.parse(story.endedAt)).replace('just started', 'under a minute')}`
            :   ''}
        </p>
    </div>
    <ol>
        {#each story.lines as line (line.id)}
            <li>
                {#if line.kind === 'said'}
                    <p class="pre">{bare(line.text)}</p>
                {:else}
                    <p class="did">{line.text}</p>
                    {#if line.on && lines(line.on).length > 1}
                        <details>
                            <summary>
                                {count(lines(line.on).length, 'line')} typed
                            </summary>
                            <code>{line.on}</code>
                        </details>
                    {:else if line.on}
                        <code>{line.on}</code>
                    {/if}
                {/if}
            </li>
        {:else}
            <li>Nothing was kept of it.</li>
        {/each}
    </ol>
{:else}
    <h1 id="sheet-title" class="big" tabindex="-1">
        {missing ? stop(missing) : 'Opening…'}
    </h1>
{/if}

<style>
    ol {
        margin-top: 20px;
        display: grid;
        gap: 14px;
    }
    .pre {
        white-space: pre-line;
    }
    .did {
        color: var(--soft);
    }
    summary {
        cursor: pointer;
        padding: 6px 0;
    }
</style>
