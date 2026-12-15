<script lang="ts">
    import type { FindingSummary } from '../../../../src/api/types.ts'
    import { evidenceView, plural } from '../words.ts'

    let { finding }: { finding: FindingSummary } = $props()
    const view = $derived(evidenceView(finding))
</script>

{#if view.kind === 'packages'}
    <ul class="packages">
        {#each view.rows as row (`${row.name}@${row.installed}`)}
            <li>
                <p>
                    <b class="mono">{row.name} {row.installed}</b>
                    <span>{row.severity} ({row.rule})</span>
                </p>
                <p class="note">
                    {row.scope}, {row.how}, {row.fix}
                </p>
                <table class="mono">
                    <thead>
                        <tr>
                            <th>Advisory</th><th>Severity</th><th>Fixed in</th>
                        </tr>
                    </thead>
                    <tbody>
                        {#each row.advisories as advisory (advisory.id)}
                            <tr>
                                <td title={advisory.summary}>{advisory.id}</td>
                                <td>{advisory.severity}</td>
                                <td>{advisory.fixed}</td>
                            </tr>
                        {/each}
                    </tbody>
                </table>
            </li>
        {/each}
    </ul>
{:else if view.kind === 'advisories'}
    <table class="mono">
        <thead>
            <tr><th>Advisory</th><th>Severity</th><th>Fixed in</th></tr>
        </thead>
        <tbody>
            {#each view.rows as row (row.id)}
                <tr>
                    <td>{row.id}</td><td>{row.severity}</td><td>{row.fixed}</td>
                </tr>
            {/each}
        </tbody>
    </table>
{:else if view.kind === 'age'}
    <p>
        <span class="mono">{view.label}</span> is {plural(view.days, 'day')} old.
    </p>
    {@render pairs(view.extra)}
{:else if view.kind === 'ci'}
    <ul class="kv">
        {#if view.cls}<li><span>Class</span><b>{view.cls}</b></li>{/if}
        {#if view.step}<li>
                <span>Failed step</span><b class="mono">{view.step}</b>
            </li>{/if}
    </ul>
    {#if view.log}<pre class="log mono">{view.log}</pre>{/if}
    {@render pairs(view.extra)}
{:else if view.kind === 'path'}
    <p class="mono path">{view.path}</p>
{:else if view.kind === 'pairs'}
    {@render pairs(view.rows)}
{/if}

{#snippet pairs(rows: [string, string][])}
    {#if rows.length}
        <ul class="kv">
            {#each rows as [key, value] (key)}
                <li><span>{key}</span><b class="mono">{value}</b></li>
            {/each}
        </ul>
    {/if}
{/snippet}

<style>
    .packages {
        list-style: none;
        padding: 0;
        margin-top: 8px;
    }
    .packages li {
        padding: 6px 0;
    }
    .packages span,
    .note {
        color: var(--ink2);
        font-size: 0.8125rem;
    }
    table {
        width: 100%;
        border-collapse: collapse;
        margin-top: 8px;
    }
    th,
    td {
        text-align: left;
        padding: 6px 12px 6px 0;
        border-bottom: 1px solid var(--rule);
        overflow-wrap: anywhere;
    }
    th {
        font-weight: 600;
        color: var(--ink2);
    }
    .kv {
        list-style: none;
        padding: 0;
        margin-top: 8px;
    }
    .kv li {
        display: flex;
        gap: 12px;
        padding: 4px 0;
        align-items: baseline;
    }
    .kv span {
        color: var(--ink2);
        min-width: 9rem;
        flex: none;
        font-size: 0.8125rem;
    }
    .kv b {
        font-weight: 400;
        overflow-wrap: anywhere;
        min-width: 0;
    }
    .log {
        margin-top: 8px;
        background: var(--raise);
        border: 1px solid var(--rule);
        border-radius: 4px;
        padding: 10px 12px;
        max-height: 10rem;
        overflow: auto;
        white-space: pre-wrap;
        overflow-wrap: anywhere;
    }
    .path {
        margin-top: 8px;
        overflow-wrap: anywhere;
    }
    @media (max-width: 899px) {
        .kv li {
            flex-direction: column;
            gap: 0;
        }
    }
</style>
