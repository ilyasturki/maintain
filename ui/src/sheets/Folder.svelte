<script lang="ts">
    import { tellProject } from '../lib/acts.ts'
    import type { Project } from '../../../src/api/product.ts'
    import { Action } from '../lib/store.svelte.ts'
    import { stop } from '../lib/words.ts'
    import Command from '../parts/Command.svelte'

    let { project }: { project: Project } = $props()
    const BRING_SECONDS = 180
    const act = new Action()
    let { folder } = $derived(project)
    const bring = (): void =>
        void act.run(() =>
            tellProject(project.id, 'folder', null, BRING_SECONDS),
        )
</script>

<h1 id="sheet-title" class="big" tabindex="-1">
    {folder ?
        'Your folder is behind what is online.'
    :   'Your folder has the latest changes.'}
</h1>
{#if folder}
    <div class="say">
        <p>{stop(folder.sentence)}</p>
        {#if folder.words}<p>Give this to the AI you build with:</p>{/if}
    </div>
    {#if folder.words}
        <Command command={folder.words} />
    {:else}
        <div class="btns">
            <button class="btn main" disabled={act.busy} onclick={bring}>
                {act.busy ? 'Bringing them' : 'Bring them there'}
            </button>
        </div>
    {/if}
{/if}
{#if act.error}<p class="wrong" role="alert">{stop(act.error)}</p>{/if}
