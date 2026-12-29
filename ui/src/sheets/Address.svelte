<script lang="ts">
    import { tellProject } from '../lib/acts.ts'
    import { Refused } from '../lib/api.ts'
    import type { Project } from '../../../src/api/product.ts'
    import { Action } from '../lib/store.svelte.ts'
    import { stop } from '../lib/words.ts'

    type Props = { project: Project; close: () => void }
    let { project, close }: Props = $props()
    const act = new Action()
    let address = $derived(project.url ?? '')
    let unopened = $state<string | null>(null)
    const save = (event: SubmitEvent) => {
        event.preventDefault()
        void act.run(async () => {
            const url = address.trim() || null
            try {
                await tellProject(project.id, 'url', {
                    url,
                    sure: url === unopened,
                })
            } catch (error) {
                if (error instanceof Refused && error.status === 409)
                    unopened = url
                throw error
            }
            close()
        })
    }
</script>

<h1 id="sheet-title" class="big" tabindex="-1">
    Where do people open {project.name}?
</h1>
<form onsubmit={save}>
    <input
        class="field"
        aria-label="Web address"
        inputmode="url"
        placeholder="example.com"
        autocomplete="off"
        autocapitalize="off"
        spellcheck="false"
        enterkeyhint="done"
        bind:value={address}
    />
    <div class="btns">
        <button class="btn main" disabled={act.busy}>
            {unopened && address.trim() === unopened ? 'Keep it' : 'Save'}
        </button>
    </div>
    {#if act.error}<p class="wrong" role="alert">{stop(act.error)}</p>{/if}
</form>

<style>
    form {
        margin-top: 14px;
    }
</style>
