<script lang="ts">
    import { BRAND } from '../../../../src/core/brand.ts'
    import { router } from '../router.svelte.ts'
    import { store } from '../store.svelte.ts'
    import { timeOf } from '../words.ts'
    import Health from './Health.svelte'
    import Tag from './Tag.svelte'

    const links = [
        { name: 'inbox', href: '#/', label: 'Inbox' },
        { name: 'apps', href: '#/apps', label: 'Apps' },
        { name: 'activity', href: '#/activity', label: 'Activity' },
    ]
    const current = $derived(
        router.route.name === 'finding' ? 'inbox'
        : router.route.name === 'app' ? 'apps'
        : router.route.name,
    )
    const footer = $derived(store.inbox?.footer)
</script>

<header class="top">
    <a class="mark mono" href="#/"><i></i>{BRAND}</a>
    <nav aria-label="Main">
        {#each links as link (link.name)}
            <a
                href={link.href}
                aria-current={current === link.name ? 'page' : undefined}
            >
                {link.label}
            </a>
        {/each}
    </nav>
    <div class="side">
        {#if footer?.paused}<Tag>Paused</Tag>{/if}
        <Health />
        {#if footer?.lastScan}
            <span class="scan num">
                Scanned {timeOf(footer.lastScan)}{footer.nextScan ?
                    `, next ${timeOf(footer.nextScan)}`
                :   ''}
            </span>
        {/if}
    </div>
</header>

<style>
    .top {
        position: relative;
        display: flex;
        flex-wrap: wrap;
        align-items: center;
        gap: 0 16px;
        min-height: 56px;
        border-bottom: 1px solid var(--rule);
    }
    .mark {
        font-weight: 600;
        font-size: 0.9375rem;
        display: flex;
        align-items: center;
        gap: 10px;
        min-height: 44px;
    }
    .mark i {
        display: block;
        width: 18px;
        height: 18px;
        border: 2px solid var(--ink);
        border-radius: 50%;
        position: relative;
    }
    .mark i::after {
        content: '';
        position: absolute;
        inset: 3px;
        border-radius: 50%;
        background: var(--ink);
    }
    nav {
        display: flex;
        gap: 4px;
        margin-left: auto;
    }
    nav a {
        display: inline-flex;
        align-items: center;
        min-height: 44px;
        padding: 0 8px;
        color: var(--ink2);
        font-size: 0.9375rem;
    }
    nav a[aria-current='page'] {
        color: var(--ink);
        font-weight: 600;
        text-decoration: underline;
        text-underline-offset: 6px;
        text-decoration-thickness: 1px;
    }
    .side {
        display: flex;
        align-items: center;
        gap: 12px;
        margin-left: auto;
    }
    .scan {
        display: none;
        color: var(--ink2);
        font-size: 0.8125rem;
    }
    @media (hover: hover) {
        nav a:hover {
            color: var(--ink);
        }
    }
    @media (min-width: 900px) {
        nav {
            margin-left: 24px;
            margin-right: auto;
        }
        .scan {
            display: inline;
        }
    }
</style>
