<script lang="ts">
    import type { EventRecord } from '../../../src/api/types.ts'
    import { loadApps, loadEvents } from '../lib/api.ts'
    import Footer from '../lib/components/Footer.svelte'
    import { live } from '../lib/live.svelte.ts'
    import { router, setQuery } from '../lib/router.svelte.ts'
    import { dayOf, describeEvent, timeOf } from '../lib/words.ts'

    const PAGE = 30
    const ACTORS = [
        ['watcher', 'Watchers'],
        ['runner', 'Runner'],
        ['agent', 'Agents'],
        ['user', 'You'],
    ] as const

    const app = $derived(router.query.get('app') ?? '')
    const actor = $derived(router.query.get('actor') ?? '')
    const apps = live(loadApps)

    function query(before?: number): URLSearchParams {
        const params = new URLSearchParams({ limit: String(PAGE) })
        if (app) params.set('app', app)
        if (actor) params.set('actor', actor)
        if (before !== undefined) params.set('before', String(before))
        return params
    }

    const first = live(
        () => loadEvents(query()),
        () => `${app}|${actor}`,
    )
    let older = $state<EventRecord[]>([])
    let next = $state<number | null>(null)
    let olderKey = $state('')
    let loading = $state(false)

    const key = $derived(`${app}|${actor}`)
    const events = $derived<EventRecord[]>([
        ...(first.data?.events ?? []),
        ...(olderKey === key ? older : []),
    ])
    const more = $derived(
        olderKey === key && older.length > 0 ?
            next
        :   (first.data?.next ?? null),
    )

    async function loadMore() {
        const last = events.at(-1)
        if (!last || loading) return
        loading = true
        try {
            const page = await loadEvents(query(last.id))
            older = olderKey === key ? [...older, ...page.events] : page.events
            olderKey = key
            next = page.next
        } finally {
            loading = false
        }
    }

    const days = $derived.by(() => {
        const out: { day: string; events: EventRecord[] }[] = []
        for (const event of events) {
            const day = dayOf(event.ts)
            const last = out.at(-1)
            if (last?.day === day) last.events.push(event)
            else out.push({ day, events: [event] })
        }
        return out
    })
</script>

<div class="hero"><h1>Activity</h1></div>

<div class="tools">
    <label>
        <span class="faint">App</span>
        <select
            value={app}
            onchange={(event) =>
                setQuery({ app: event.currentTarget.value || null })}
        >
            <option value="">All apps</option>
            {#each apps.data?.apps ?? [] as entry (entry.id)}
                <option value={entry.id}>{entry.name}</option>
            {/each}
        </select>
    </label>
    <label>
        <span class="faint">Who</span>
        <select
            value={actor}
            onchange={(event) =>
                setQuery({ actor: event.currentTarget.value || null })}
        >
            <option value="">Everyone</option>
            {#each ACTORS as [value, label] (value)}
                <option {value}>{label}</option>
            {/each}
        </select>
    </label>
</div>

{#if first.data}
    {#each days as group (group.day)}
        <h2>{group.day}</h2>
        <ul class="list">
            {#each group.events as event (event.id)}
                <li>
                    <span class="time faint num">{timeOf(event.ts)}</span>
                    {#if event.findingId}
                        <a href="#/f/{event.findingId}">
                            {describeEvent(event)}
                        </a>
                    {:else}
                        <span>{describeEvent(event)}</span>
                    {/if}
                </li>
            {/each}
        </ul>
    {:else}
        <p class="muted none">
            Nothing has happened{app || actor ? ' with these filters' : ' yet'}.
        </p>
    {/each}
    {#if more !== null}
        <button
            class="more"
            type="button"
            disabled={loading}
            onclick={loadMore}
        >
            Show older
        </button>
    {/if}
{:else if first.error}
    <p role="alert">{first.error}</p>
{/if}
<Footer />

<style>
    .hero {
        padding: 28px 0 8px;
    }
    .tools {
        display: flex;
        gap: 12px 20px;
        flex-wrap: wrap;
        padding: 12px 0 8px;
    }
    label {
        display: grid;
        gap: 2px;
    }
    select {
        min-height: 44px;
        min-width: 11rem;
        border: 1px solid var(--ink);
        border-radius: 6px;
        background: var(--raise);
        padding: 0 10px;
        font-size: 1rem;
    }
    h2 {
        font-size: 0.9375rem;
        font-weight: 600;
        padding: var(--s5) 0 var(--s2);
    }
    .list {
        list-style: none;
        padding: 0;
        border-top: 1px solid var(--ink);
    }
    li {
        display: flex;
        gap: 14px;
        padding: 10px 0;
        border-bottom: 1px solid var(--rule);
        min-height: 44px;
        align-items: baseline;
    }
    .time {
        flex: none;
        min-width: 3.2rem;
    }
    li a,
    li span:last-child {
        overflow-wrap: anywhere;
        min-width: 0;
    }
    @media (hover: hover) {
        li:hover {
            background: var(--raise);
        }
    }
    .more {
        margin-top: var(--s4);
        min-height: 48px;
        padding: 0 18px;
        border: 1px solid var(--ink);
        border-radius: 6px;
        font-weight: 600;
    }
    .more:disabled {
        opacity: 0.45;
    }
    .none {
        padding: 16px 0;
    }
</style>
