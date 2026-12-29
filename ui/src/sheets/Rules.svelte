<script lang="ts">
    import { tick } from 'svelte'
    import { tellProject } from '../lib/acts.ts'
    import type { Project } from '../../../src/api/product.ts'
    import { Action } from '../lib/store.svelte.ts'
    import { stop } from '../lib/words.ts'

    let { project }: { project: Project } = $props()
    const act = new Action()
    let rule = $state('')
    let editing = $state<number | null>(null)
    let edited = $state('')
    let list = $state<HTMLElement>()

    const save = (rules: string[]) =>
        act.run(() => tellProject(project.id, 'rules', { rules }))
    // The one acted on is gone: the keyboard goes on from its nearest.
    async function focusOn(at: number, tool: string): Promise<void> {
        await tick()
        const found = list?.querySelectorAll<HTMLElement>(`[data-${tool}]`)[at]
        ;(found ?? list?.querySelector<HTMLElement>('.new input'))?.focus()
    }
    const remove = async (at: number) => {
        const rest = project.rules.filter((_, i) => i !== at)
        if (await save(rest)) void focusOn(Math.min(at, rest.length - 1), 'out')
    }
    const close = (at: number): void => {
        editing = null
        void focusOn(at, 'edit')
    }
    const change = async (event: SubmitEvent, at: number) => {
        event.preventDefault()
        if (!edited.trim()) {
            act.error =
                'A rule cannot be empty, so it stays as it was. Remove takes it away'
            return close(at)
        }
        const rules = project.rules.map((r, i) => (i === at ? edited : r))
        if (await save(rules)) close(at)
    }
    const add = async (event: SubmitEvent) => {
        event.preventDefault()
        if (!rule.trim()) return
        if (await save([...project.rules, rule.trim()])) rule = ''
    }
    const focused = (node: HTMLElement): void => node.focus()
</script>

<h1 id="sheet-title" class="big" tabindex="-1">What must it never do?</h1>
<div class="say">
    <p>
        Every change to {project.name} is read against your rules before it goes online.
        When that cannot be done, it waits.
    </p>
</div>
<div class="list" bind:this={list}>
    {#each project.rules as text, index (`${index}${text}`)}
        <div class="row1 one">
            {#if editing === index}
                <form onsubmit={(event) => change(event, index)}>
                    <input
                        class="field"
                        aria-label="Rule"
                        maxlength="300"
                        autocomplete="off"
                        bind:value={edited}
                        {@attach focused}
                        onkeydown={(event) => {
                            if (event.key !== 'Escape') return
                            event.preventDefault()
                            act.error = null
                            close(index)
                        }}
                    />
                    <button class="btn main" disabled={act.busy}>Save</button>
                </form>
            {:else}
                <div>
                    <p>{text}</p>
                    {#if project.ruleKeeps[index]}
                        <small>{project.ruleKeeps[index]}</small>
                    {/if}
                    <p class="tools">
                        <button
                            class="tap"
                            data-edit
                            aria-label="Edit: {text}"
                            onclick={() => {
                                edited = text
                                editing = index
                            }}
                        >
                            Edit
                        </button>
                        <button
                            class="tap"
                            data-out
                            aria-label="Remove: {text}"
                            disabled={act.busy}
                            onclick={() => remove(index)}
                        >
                            Remove
                        </button>
                    </p>
                </div>
            {/if}
        </div>
    {/each}
    <form class="new" onsubmit={add}>
        <input
            class="field"
            aria-label="New rule"
            placeholder="Never change the logo"
            maxlength="300"
            autocomplete="off"
            enterkeyhint="done"
            bind:value={rule}
        />
        <button class="btn" disabled={act.busy}>Add</button>
    </form>
    {#if act.error}<p class="wrong" role="alert">{stop(act.error)}</p>{/if}
</div>

<style>
    .list {
        margin-top: 16px;
    }
    form {
        display: grid;
        grid-template-columns: 1fr auto;
        align-items: end;
        gap: 14px;
    }
    .new {
        padding-top: 12px;
        border-top: 1.5px solid var(--ink);
    }
    .tools {
        display: flex;
        gap: 24px;
        margin-top: 10px;
        font-size: 1.125rem;
    }
    .tools .tap {
        min-width: 44px;
        text-align: left;
    }
</style>
