<script lang="ts">
    import type { AppSummary } from '../../../src/api/types.ts'
    import { loadApps } from '../lib/api.ts'
    import Footer from '../lib/components/Footer.svelte'
    import Tag from '../lib/components/Tag.svelte'
    import { live } from '../lib/live.svelte.ts'
    import { router, setQuery } from '../lib/router.svelte.ts'
    import { ago, plural } from '../lib/words.ts'

    const apps = live(loadApps)
    const q = $derived(router.query.get('q') ?? '')
    const onlyOpen = $derived(router.query.get('open') === '1')

    const fold = (text: string) =>
        text.normalize('NFD').replaceAll(/\p{M}/gu, '').toLowerCase()
    const total = (app: AppSummary) =>
        Object.values(app.openFindings).reduce((sum, n) => sum + n, 0)

    const shown = $derived(
        (apps.data?.apps ?? []).filter(
            (app) =>
                (!q
                    || fold(`${app.name} ${app.stacks.join(' ')}`).includes(
                        fold(q),
                    ))
                && (!onlyOpen || total(app) > 0),
        ),
    )

    function severities(app: AppSummary): string[] {
        const out: string[] = []
        for (const key of [
            'critical',
            'high',
            'medium',
            'low',
            'info',
        ] as const)
            if (app.openFindings[key])
                out.push(`${app.openFindings[key]} ${key}`)
        return out
    }
</script>

<div class="hero">
    <h1>Apps</h1>
    <p class="faint">
        {#if apps.data}{plural(
                shown.length,
                'app',
            )}{#if shown.length !== apps.data.apps.length}
                of {apps.data.apps.length}{/if}{/if}
    </p>
</div>

<div class="tools">
    <input
        type="search"
        value={q}
        placeholder="Search apps"
        aria-label="Search apps"
        autocomplete="off"
        enterkeyhint="search"
        oninput={(event) => setQuery({ q: event.currentTarget.value || null })}
    />
    <label class="check">
        <input
            type="checkbox"
            checked={onlyOpen}
            onchange={(event) =>
                setQuery({ open: event.currentTarget.checked ? '1' : null })}
        />
        Has something open
    </label>
</div>

{#if apps.data}
    <ul class="list">
        {#each shown as app (app.id)}
            <li class="row">
                <a href="#/apps/{app.id}">
                    <span class="name mono">{app.name}</span>
                    <span class="info">
                        <span class="meta muted">
                            {app.tier}{app.stacks.length ?
                                `, ${app.stacks.join(' ')}`
                            :   ''}
                        </span>
                        {#if app.configError}
                            <span class="err">
                                Config error: {app.configError}
                            </span>
                        {/if}
                    </span>
                    <span class="open num" class:quiet={total(app) === 0}>
                        {total(app) === 0 ? 'nothing open' : (
                            severities(app).join(', ')
                        )}
                    </span>
                    <span class="scan faint num">
                        {#if app.paused}<Tag>Paused</Tag>{/if}
                        {app.lastScan ?
                            `scanned ${ago(app.lastScan)}`
                        :   'not scanned yet'}
                    </span>
                </a>
            </li>
        {:else}
            <li class="none muted">
                {apps.data.apps.length ?
                    'No app matches.'
                :   'No apps yet. Run maintain add <path>.'}
            </li>
        {/each}
    </ul>
{:else if apps.error}
    <p role="alert">{apps.error}</p>
{/if}
<Footer />

<style>
    .hero {
        padding: 28px 0 8px;
        display: flex;
        align-items: baseline;
        justify-content: space-between;
    }
    .tools {
        display: flex;
        flex-wrap: wrap;
        gap: 8px 20px;
        align-items: center;
        padding: 12px 0 16px;
    }
    input[type='search'] {
        flex: 1 1 220px;
        min-height: 44px;
        border: 1px solid var(--ink);
        border-radius: 6px;
        background: var(--raise);
        padding: 0 12px;
        font-size: 1rem;
    }
    .check {
        flex: 1 1 100%;
        display: inline-flex;
        align-items: center;
        gap: 8px;
        min-height: 44px;
        cursor: pointer;
    }
    .check input {
        width: 20px;
        height: 20px;
        accent-color: var(--act);
    }
    .list {
        list-style: none;
        padding: 0;
        border-top: 1px solid var(--ink);
    }
    .row {
        border-bottom: 1px solid var(--rule);
    }
    .row a {
        display: grid;
        gap: 2px;
        padding: 12px 0;
        min-height: 44px;
    }
    .name {
        font-size: 0.9375rem;
    }
    .info {
        display: grid;
    }
    .err {
        color: var(--bad);
        font-size: 0.8125rem;
        overflow-wrap: anywhere;
    }
    .quiet {
        color: var(--ink3);
    }
    .scan {
        display: flex;
        gap: 8px;
        align-items: center;
    }
    .none {
        padding: 16px 0;
    }
    @media (hover: hover) {
        .row:hover {
            background: var(--raise);
        }
    }
    @media (min-width: 900px) {
        .row a {
            grid-template-columns: 180px minmax(0, 1fr) 220px 200px;
            gap: 0 20px;
            align-items: baseline;
            padding: 10px 0;
        }
        .scan {
            justify-content: flex-end;
        }
    }
</style>
