<script lang="ts">
    import { tellProject } from '../lib/acts.ts'
    import type { Project } from '../../../src/api/product.ts'
    import { Action } from '../lib/store.svelte.ts'
    import { stop } from '../lib/words.ts'

    type Props = {
        project: Project
        // The one it cannot start without.
        lacking?: boolean
        close: () => void
    }
    let { project, lacking = false, close }: Props = $props()
    const act = new Action()
    let given = $state('')
    let picked = $state<string | null>(null)
    let changing = $derived(lacking ? project.needsSetting : picked)

    const set = (name: string, value: string) =>
        act.run(async () => {
            await tellProject(project.id, 'setting', { name, value })
            given = ''
            picked = null
        })
    const save = async (event: SubmitEvent) => {
        event.preventDefault()
        if (!changing || !given.trim()) return
        if ((await set(changing, given)) && lacking) close()
    }
    const focused = (node: HTMLElement): void =>
        node.focus({ preventScroll: true })
</script>

{#snippet field(name: string)}
    <form onsubmit={save}>
        <input
            class="field"
            type="password"
            aria-label="Value of {name}"
            placeholder="Paste its value"
            autocomplete="off"
            enterkeyhint="done"
            data-first
            bind:value={given}
            {@attach focused}
        />
        <button class="btn main" disabled={act.busy}>Save</button>
    </form>
{/snippet}

{#if lacking}
    <h1 id="sheet-title" class="big" tabindex="-1">
        {project.needsSetting ?
            `${project.name} cannot start without ${project.needsSetting}.`
        :   `${project.name} has what it needs.`}
    </h1>
{:else}
    <h1 id="sheet-title" class="big" tabindex="-1">
        What {project.name} needs to start
    </h1>
{/if}
<div class="say">
    <p>
        {lacking && project.needsSetting ?
            'The AI that made your app can tell you its value. '
        :   ''}It is kept on this computer, and the AI never sees it.
    </p>
</div>
{#if lacking}
    {#if project.needsSetting}{@render field(project.needsSetting)}{/if}
{:else}
    <div class="list">
        {#each project.settings as name (name)}
            <div class="row1 one">
                <div>
                    <p>{name}</p>
                    {#if changing === name}
                        {@render field(name)}
                    {:else}
                        <p class="tools">
                            <button
                                class="tap"
                                aria-label="Change {name}"
                                onclick={() => {
                                    given = ''
                                    picked = name
                                }}
                            >
                                Change
                            </button>
                            <button
                                class="tap"
                                aria-label="Remove {name}"
                                disabled={act.busy}
                                onclick={() => set(name, '')}
                            >
                                Remove
                            </button>
                        </p>
                    {/if}
                </div>
            </div>
        {:else}
            <p>Nothing.</p>
        {/each}
    </div>
{/if}
{#if act.error}<p class="wrong" role="alert">{stop(act.error)}</p>{/if}

<style>
    .list {
        margin-top: 16px;
    }
    form {
        display: grid;
        grid-template-columns: 1fr auto;
        align-items: end;
        gap: 14px;
        margin-top: 12px;
    }
    .tools {
        display: flex;
        gap: 24px;
        margin-top: 10px;
        font-size: 1.125rem;
    }
</style>
