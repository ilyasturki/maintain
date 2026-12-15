<script lang="ts">
    import type { FindingSummary } from '../../../../src/api/types.ts'
    import {
        SEVERITY_RANK,
        type PackageView,
        evidenceView,
        plural,
    } from '../words.ts'

    let { finding }: { finding: FindingSummary } = $props()
    const view = $derived(evidenceView(finding))
    const SHOWN = 5
    let everyone = $state(false)

    function ranked(rows: PackageView[]): PackageView[] {
        const real = rows.filter((row) => !row.notice)
        return (real.length > 0 ? real : rows).toSorted(
            (a, b) =>
                (SEVERITY_RANK[a.severity as keyof typeof SEVERITY_RANK] ?? 9)
                    - (SEVERITY_RANK[b.severity as keyof typeof SEVERITY_RANK]
                        ?? 9)
                || Number(b.production) - Number(a.production)
                || a.name.localeCompare(b.name),
        )
    }
</script>

{#if view.kind === 'packages'}
    {@const rows = ranked(view.rows)}
    {@const prod = rows.filter((row) => row.production).length}
    {@const fixable = rows.filter((row) => row.fixedIn).length}
    {@const uses = [
        prod ? `${prod} used in production` : '',
        rows.length - prod ? `${rows.length - prod} only in development` : '',
    ].filter(Boolean)}
    <p class="summary">
        {plural(rows.length, 'vulnerable package')}{uses.length ?
            `: ${uses.join(', ')}`
        :   ''}.
        {#if fixable}
            {fixable === rows.length ?
                rows.length === 1 ?
                    'It'
                :   'All'
            :   fixable} can be fixed by an update.
        {:else}
            None can be fixed by an update yet.
        {/if}
    </p>
    <table class="pk">
        <thead>
            <tr>
                <th>Package</th>
                <th>Installed</th>
                <th>Fixed in</th>
                <th>Used in</th>
                <th>Brought in by</th>
            </tr>
        </thead>
        <tbody>
            {#each everyone ? rows : rows.slice(0, SHOWN) as row (`${row.name}@${row.installed}`)}
                <tr data-package={row.name}>
                    <td class="mono nm" data-label="Package">
                        {row.name}
                        <span class="sv">{row.severity}</span>
                    </td>
                    <td class="mono" data-label="Installed">{row.installed}</td>
                    <td class="mono" data-label="Fixed in">
                        {row.fixedIn ?? 'no update fixes it'}
                    </td>
                    <td data-label="Used in">
                        {row.production ?
                            row.scope === 'unknown' ?
                                'not known'
                            :   'production'
                        :   'development'}
                    </td>
                    <td data-label="Brought in by" class:none={!row.broughtBy}>
                        {row.broughtBy}
                    </td>
                </tr>
                {#if row.advisories.length > 0}
                    <tr class="adv">
                        <td colspan="5">
                            <details>
                                <summary>
                                    {plural(
                                        row.advisories.length,
                                        'advisory',
                                        'advisories',
                                    )}
                                </summary>
                                <ul>
                                    {#each row.advisories as advisory (advisory.id)}
                                        <li>
                                            <span class="mono">
                                                {advisory.id}
                                            </span>
                                            <span>{advisory.severity}</span>
                                            <span>
                                                fixed in {advisory.fixed}
                                            </span>
                                            {#if advisory.summary}
                                                <span class="muted">
                                                    {advisory.summary}
                                                </span>
                                            {/if}
                                        </li>
                                    {/each}
                                </ul>
                            </details>
                        </td>
                    </tr>
                {/if}
            {/each}
        </tbody>
    </table>
    {#if rows.length > SHOWN}
        <button
            class="more"
            type="button"
            aria-expanded={everyone}
            onclick={() => (everyone = !everyone)}
        >
            {everyone ?
                'Show only the five worst'
            :   `Show ${rows.length - SHOWN} more`}
        </button>
    {/if}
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
    .summary {
        margin-top: 8px;
    }
    .pk {
        margin-top: 10px;
    }
    .sv {
        display: block;
        color: var(--ink2);
        font-size: 0.75rem;
    }
    .adv td {
        padding-top: 0;
    }
    .adv summary {
        cursor: pointer;
        min-height: 32px;
        display: inline-flex;
        align-items: center;
        color: var(--ink2);
        font-size: 0.875rem;
        text-decoration: underline;
        text-underline-offset: 3px;
    }
    .adv ul {
        list-style: none;
        padding: 0;
    }
    .adv li {
        display: flex;
        flex-wrap: wrap;
        gap: 2px 12px;
        padding: 4px 0;
        font-size: 0.8125rem;
        overflow-wrap: anywhere;
    }
    .more {
        min-height: 44px;
        padding: 0 4px;
        text-decoration: underline;
        text-underline-offset: 3px;
        font-weight: 600;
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
        .pk thead {
            display: none;
        }
        .pk,
        .pk tbody,
        .pk tr,
        .pk td {
            display: block;
        }
        .pk tr:not(.adv) {
            padding-top: 8px;
        }
        .pk td {
            border: 0;
            padding: 1px 0;
        }
        .pk td.none {
            display: none;
        }
        .pk td:not(.nm)::before {
            content: attr(data-label) ': ';
            color: var(--ink2);
        }
        .pk .nm {
            font-weight: 600;
        }
        .kv li {
            flex-direction: column;
            gap: 0;
        }
    }
</style>
