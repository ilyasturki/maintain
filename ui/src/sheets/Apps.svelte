<script lang="ts">
    import type { Home, ProjectCard } from '../../../src/api/product.ts'
    import { on } from '../lib/api.ts'
    import { openSheet } from '../lib/router.svelte.ts'

    let { home, at }: { home: Home; at: string } = $props()

    const asks = (app: ProjectCard): boolean =>
        home.needsYou.some(
            (need) =>
                need.projectId === app.id
                || need.same.some(({ projectId }) => projectId === app.id),
        )
    const says = (app: ProjectCard): string =>
        !app.focus ? 'Not started'
        : app.state === 'paused' ? 'Paused'
        : asks(app) ? 'Has a question'
        : app.state === 'working' ? 'Being worked on'
        : !app.quiet || app.checked === false ? 'Look at it'
        : app.checked ? 'Works'
        : 'Not checked yet'
</script>

<h1 id="sheet-title" class="big" tabindex="-1">Your apps</h1>
<div class="list">
    {#each home.apps as app (app.id)}
        <a
            class="row1 two"
            href="#/apps/{on(app.id)}"
            aria-current={app.id === at ? 'page' : undefined}
            onclick={(event) => {
                // Its own row leads on, to what was done and its settings.
                if (app.id !== at) return
                event.preventDefault()
                openSheet('done')
            }}
        >
            <u>{app.name}</u><span>{says(app)}</span>
        </a>
    {/each}
</div>
<div class="btns"><a class="btn" href="#/start/app">Add an app</a></div>

<style>
    .list {
        margin-top: 16px;
    }
</style>
