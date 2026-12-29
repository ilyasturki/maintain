<script lang="ts">
    import { on, post } from '../lib/api.ts'
    import type { Project } from '../../../src/api/product.ts'
    import { forgetApp } from '../lib/kept.ts'
    import { replace } from '../lib/router.svelte.ts'
    import { Action, loadHome } from '../lib/store.svelte.ts'
    import { stop } from '../lib/words.ts'

    type Props = { project: Project; close: () => void }
    let { project, close }: Props = $props()
    const SECONDS = 40
    const act = new Action()
    const remove = (): void =>
        void act.run(async () => {
            await post<'/api/projects/:id/remove'>(
                `/api/projects/${on(project.id)}/remove`,
                null,
                SECONDS,
            )
            forgetApp(project.id)
            await loadHome()
            replace('#/')
        })
</script>

<h1 id="sheet-title" class="big" tabindex="-1">Remove {project.name}?</h1>
<div class="say">
    <p>
        Nobody looks after it any more, and what was done here is forgotten. The
        app itself, its files and what is online stay as they are.
    </p>
</div>
<div class="btns">
    <button class="btn main" disabled={act.busy} onclick={remove}>
        Remove it
    </button>
    <button class="btn" data-first onclick={close}>Keep it</button>
</div>
{#if act.error}<p class="wrong" role="alert">{stop(act.error)}</p>{/if}
