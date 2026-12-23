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

<details>
    <summary>Technical details</summary>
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
                    <a
                        class="lnk"
                        href="#/changes/{on(change.id)}/runs/{run.id}"
                    >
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
            <a class="lnk" href={tech.link} target="_blank" rel="noreferrer">
                Open it where its code lives
            </a>
        {/if}
    </div>
</details>

<style>
    details {
        border-top: 1px solid var(--line);
        font-size: 0.8125rem;
        color: var(--ink-2);
    }
    summary {
        min-height: 44px;
        display: flex;
        align-items: center;
        cursor: pointer;
    }
    .body {
        display: grid;
        gap: 12px;
        padding-bottom: 16px;
        overflow-wrap: anywhere;
    }
    .pre {
        white-space: pre-line;
    }
    ul {
        list-style: none;
        display: grid;
        gap: 4px;
    }
    li {
        display: flex;
        justify-content: space-between;
        gap: 12px;
    }
    .run {
        display: flex;
        justify-content: space-between;
        align-items: center;
        gap: 12px;
        min-height: 44px;
    }
    li span:last-child {
        white-space: nowrap;
        font-variant-numeric: tabular-nums;
    }
    code,
    pre {
        font-size: 0.75rem;
    }
    pre {
        max-height: 240px;
        overflow: auto;
        white-space: pre-wrap;
        font-family: ui-monospace, monospace;
    }
    @media (hover: hover) {
        summary:hover {
            color: var(--ink);
        }
    }
</style>
