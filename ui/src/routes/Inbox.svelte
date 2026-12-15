<script lang="ts">
    import { confirmation } from '../lib/confirm.svelte.ts'
    import { tick } from 'svelte'
    import { approve } from '../lib/actions.ts'
    import AttentionRow from '../lib/components/AttentionRow.svelte'
    import DoneRow from '../lib/components/DoneRow.svelte'
    import Footer from '../lib/components/Footer.svelte'
    import Row from '../lib/components/Row.svelte'
    import Section from '../lib/components/Section.svelte'
    import { store } from '../lib/store.svelte.ts'
    import { checksLine, plural, timeOf } from '../lib/words.ts'

    const inbox = $derived(store.inbox)
    let list = $state<HTMLElement>()

    function rows(): HTMLAnchorElement[] {
        return [
            ...(list?.querySelectorAll<HTMLAnchorElement>(
                '[data-row][data-state]',
            ) ?? []),
        ]
    }

    function focusNear(id: string, index: number) {
        void tick().then(() => {
            const now = rows()
            const same = now.find((row) => row.dataset.id === id)
            ;(same ?? now[Math.min(index, now.length - 1)])?.focus()
            return null
        })
    }

    function onkeydown(event: KeyboardEvent) {
        if (confirmation.open) return
        const target = event.target as HTMLElement
        if (
            target.closest('input, textarea, select')
            || event.metaKey
            || event.ctrlKey
            || event.altKey
        )
            return
        const all = rows()
        const current = all.indexOf(document.activeElement as HTMLAnchorElement)
        if (event.key === 'j' && all.length)
            all[Math.min(current + 1, all.length - 1)]?.focus()
        else if (event.key === 'k' && all.length)
            all[Math.max(current - 1, 0)]?.focus()
        else if (event.key === 'a' && current >= 0) {
            const row = all[current]
            if (row?.dataset.state === 'proposed' && !row.dataset.pending) {
                const item = inbox?.proposed.find(
                    (entry) => entry.id === row.dataset.id,
                )
                if (item)
                    void approve(
                        { ...item, checks: checksLine(item.proofs) },
                        { after: () => focusNear(item.id, current) },
                    )
            }
        }
    }

    function settled(id: string) {
        const all = rows()
        const index = all.findIndex((row) => row.dataset.id === id)
        if (document.activeElement === document.body || index >= 0)
            focusNear(id, Math.max(index, 0))
    }
</script>

<svelte:window {onkeydown} />

{#if inbox}
    {@const n = inbox.count}
    {@const scanned = inbox.footer.lastScan !== null}
    <div class="hero">
        <div>
            <h1>{n ? `${n} waiting for you` : 'Nothing waiting'}</h1>
            {#if !n && !scanned}
                <p class="muted lede">Nothing has been scanned yet.</p>
            {:else if !n && inbox.rest.findings === 0}
                <p class="muted lede">Every app is fine. You can close this.</p>
            {:else if !n}
                <p class="muted lede">
                    Nothing needs you now.{inbox.footer.nextScan ?
                        ` The next scan is at ${timeOf(inbox.footer.nextScan)}.`
                    :   ''}
                </p>
            {/if}
        </div>
        <p class="keys faint">J K move, Enter open, A approve</p>
    </div>

    <div bind:this={list}>
        {#if inbox.proposed.length || inbox.needsYou.length}
            <Section title="Only you can settle">
                {#each inbox.proposed as item (item.id)}
                    <Row {item} onsettled={settled} />
                {/each}
                {#each inbox.needsYou as item (item.id)}
                    <Row {item} />
                {/each}
            </Section>
        {/if}
        {#if inbox.attention.length}
            <Section title="Worth your attention">
                {#each inbox.attention as row (row.key)}
                    <AttentionRow {row} />
                {/each}
            </Section>
        {/if}

        <Section
            title="Done alone"
            note={`last 7 days, ${plural(inbox.done.length, 'merge')}`}
        >
            {#each inbox.done as item (item.id)}
                <DoneRow {item} />
            {:else}
                <li class="none muted">Nothing merged in the last 7 days.</li>
            {/each}
        </Section>

        {#if scanned || inbox.rest.findings > 0}
            <p class="fold">
                {#if inbox.rest.findings === 0}
                    <svg
                        viewBox="0 0 16 16"
                        width="16"
                        height="16"
                        fill="none"
                        stroke="currentColor"
                        stroke-width="2"
                        stroke-linecap="round"
                        stroke-linejoin="round"
                        aria-hidden="true"
                    >
                        <path d="M3 8.5l3.2 3L13 4.5" />
                    </svg>
                {/if}
                <span>
                    {#if inbox.apps.total === 0}
                        No apps yet. Run <code class="mono">
                            maintain add &lt;path&gt;
                        </code>.
                    {:else}
                        {#if inbox.rest.findings > 0}
                            {plural(inbox.rest.findings, 'other finding')} in {plural(
                                inbox.rest.apps,
                                'app',
                            )}, less serious.
                        {/if}
                        {#if inbox.apps.quiet === inbox.apps.total}
                            All {inbox.apps.total} apps have nothing open.
                        {:else}
                            {inbox.apps.quiet} of {inbox.apps.total} apps
                            {inbox.apps.quiet === 1 ? 'has' : 'have'} nothing open.
                        {/if}
                        <a class="all" href="#/apps?open=1">The full list</a>
                    {/if}
                </span>
            </p>
        {/if}
    </div>
    <Footer />
{:else if store.error}
    <p class="empty" role="alert">{store.error}</p>
{/if}

<style>
    .hero {
        padding: 28px 0 8px;
    }
    .lede {
        margin-top: 6px;
    }
    .keys {
        display: none;
    }
    .empty {
        padding: 28px 0 0;
    }
    .all {
        text-decoration: underline;
        text-underline-offset: 3px;
        color: var(--ink);
        display: inline-block;
        min-height: 24px;
    }
    .fold {
        margin-top: var(--s5);
        padding: 14px 0;
        border-top: 1px solid var(--rule);
        border-bottom: 1px solid var(--rule);
        color: var(--ink2);
        font-size: 0.9375rem;
        display: flex;
        gap: 10px;
        align-items: center;
        min-height: 48px;
    }
    .fold svg {
        color: var(--pass);
        flex: none;
    }
    .none {
        padding: 14px 0;
        border-bottom: 1px solid var(--rule);
    }
    @media (min-width: 900px) {
        .hero {
            padding-top: 44px;
            display: flex;
            justify-content: space-between;
            align-items: end;
        }
        .keys {
            display: block;
            text-align: right;
        }
    }
</style>
