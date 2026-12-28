<script lang="ts">
    import type { Change } from '../../../src/api/product.ts'
    import { on } from '../lib/api.ts'
    import { count, engineName, usd } from '../lib/words.ts'

    let { change }: { change: Change } = $props()
    let tech = $derived(change.technical)
    const total = (key: 'added' | 'removed') =>
        tech.files.reduce((sum, file) => sum + file[key], 0)
    let cost = $derived(
        change.costUsd !== null ? `Cost ${usd(change.costUsd)}.`
        : change.costShare === null ? null
        : change.costShare < 1 ? 'Used less than 1% of your plan’s week.'
        : `Used about ${Math.round(change.costShare)}% of your plan’s week.`,
    )
</script>

<h1 id="sheet-title" class="big" tabindex="-1">For someone who builds apps</h1>
<div class="body">
    {#if cost}<p>{cost}</p>{/if}
    <p>{tech.title}</p>
    {#if tech.detail && tech.detail !== tech.title}
        <p class="pre">{tech.detail}</p>
    {/if}
    {#if tech.files.length > 0}
        <p>
            {count(tech.files.length, 'file')} changed, {count(
                total('added'),
                'line',
            )} added,
            {total('removed')} removed
        </p>
        <ul>
            {#each tech.files.slice(0, 40) as file (file.path)}
                <li>
                    <code>{file.path}</code>
                    <span>+{file.added} −{file.removed}</span>
                </li>
            {/each}
        </ul>
    {/if}
    {#if tech.checks.length > 0}
        <ul>
            {#each tech.checks as check, i (i)}
                <li>
                    <span>{check.name}</span><span>
                        {check.result}
                    </span>
                </li>
            {/each}
        </ul>
    {/if}
    {#if tech.leftOut}
        <p>
            Not part of the change, as the app’s .gitignore asks: {tech.leftOut}
        </p>
    {/if}
    {#if tech.error}<pre>{tech.error}</pre>{/if}
    {#each tech.runs as run (run.id)}
        <p class="run">
            <span>{run.purpose} with {engineName(run)}</span>
            {#if run.told}
                <a class="tap" href="#/changes/{on(change.id)}/runs/{run.id}">
                    Read what it did
                </a>
            {/if}
        </p>
    {/each}
    {#if tech.branch}<p>Branch <code>{tech.branch}</code></p>{/if}
    {#if tech.commit}<p>
            Commit <code>{tech.commit.slice(0, 12)}</code>
        </p>{/if}
    {#if tech.link}
        <a class="tap" href={tech.link} target="_blank" rel="noreferrer">
            Open it where its code lives
        </a>
    {/if}
</div>

<style>
    .body {
        display: grid;
        gap: 14px;
        margin-top: 16px;
        overflow-wrap: anywhere;
    }
    .pre {
        white-space: pre-line;
    }
    li,
    .run {
        display: flex;
        flex-wrap: wrap;
        justify-content: space-between;
        gap: 2px 16px;
    }
    li {
        padding: 5px 0 3px;
        border-top: 1px solid var(--veil);
    }
    pre {
        max-height: 240px;
        overflow: auto;
    }
</style>
