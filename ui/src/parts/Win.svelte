<script lang="ts">
    import type { NeedsYou, ProjectCard } from '../../../src/api/product.ts'
    import { router } from '../lib/router.svelte.ts'
    import { store } from '../lib/store.svelte.ts'
    import { callLine, count } from '../lib/words.ts'
    import Glass from './Glass.svelte'

    type Props = { app: ProjectCard; needs: NeedsYou[]; many?: boolean }
    let { app, needs, many = false }: Props = $props()

    let works = $derived(app.state === 'working' && store.alive)
    let calls = $derived(needs.length > 0 && !store.lost)
    let offers = $derived(
        app.suggestions > 0 && !store.lost ?
            count(app.suggestions, 'suggestion')
        :   null,
    )
    let line = $derived(
        works || app.state !== 'working' ?
            app.state === 'calling' && calls ? null
            : app.quiet ? (offers ?? 'Resting')
            : works ? `Now: ${app.line}`
            : app.line
        :   null,
    )
    let short = $derived(
        works ? 'Working'
        : app.state === 'paused' ? 'Paused'
        : app.state === 'new' ? 'No job yet'
        : app.quiet ? offers
        : null,
    )
</script>

<a
    href="#/apps/{encodeURIComponent(app.id)}"
    data-app={app.id}
    data-look={app.state === 'paused' ? 'closed'
    : works ? 'bright'
    : 'dimmed'}
    data-calls={calls}
>
    <Glass
        name={app.name}
        picture={app.picture}
        look={app.state === 'paused' ? 'closed'
        : works ? 'bright'
        : 'dimmed'}
        {calls}
        pane={router.pane === app.id ? 'pane' : undefined}
    />
    <span class="cap" class:many>
        <b>{app.name}</b>
        {#if many ? short : line}
            <span class:aside={calls && !works} class:whole={!works}>
                {many ? short : line}
            </span>
        {/if}
        {#if calls}<em>{many ? 'Needs you' : callLine(needs)}</em>{/if}
    </span>
</a>

<style>
    a {
        display: block;
        min-width: 0;
        border-radius: 3px;
    }
    a:active {
        transform: scale(0.99);
    }
    .cap {
        display: block;
        padding-top: 11px;
        font-size: 0.8125rem;
        line-height: 1.38;
        min-height: calc(11px + 1.45rem + 1.38em);
    }
    .many {
        min-height: 0;
    }
    b {
        display: block;
        font-size: 1rem;
        line-height: 1.45;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
    }
    .cap span {
        display: -webkit-box;
        -webkit-line-clamp: 2;
        line-clamp: 2;
        -webkit-box-orient: vertical;
        overflow: hidden;
        color: var(--ink-2);
        text-wrap: pretty;
    }
    .cap .whole {
        -webkit-line-clamp: 4;
        line-clamp: 4;
    }
    em {
        display: block;
        font-style: normal;
        font-weight: 500;
        color: var(--call-ink);
    }
    .many b {
        font-size: 0.8125rem;
        line-height: 1.3;
        white-space: normal;
        display: -webkit-box;
        -webkit-line-clamp: 2;
        line-clamp: 2;
        -webkit-box-orient: vertical;
    }
    @media (max-width: 999px) {
        .aside {
            display: none;
        }
    }
</style>
