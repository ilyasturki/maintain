<script lang="ts">
    import { onMount } from 'svelte'
    import { jobOf } from '../lib/acts.ts'
    import type { Project } from '../../../src/api/product.ts'
    import { JOBS, stop } from '../lib/words.ts'

    let { project }: { project: Project } = $props()
    // svelte-ignore state_referenced_locally
    const choice = jobOf(project.id)
    onMount(() => () => (choice.error = null))
</script>

<h1 id="sheet-title" class="big" tabindex="-1">
    What should it do for {project.name}?
</h1>
<div class="list" role="radiogroup" aria-labelledby="sheet-title">
    {#each JOBS as job (job.id)}
        <label class="row1 radio">
            <input
                type="radio"
                name="job"
                value={job.id}
                checked={choice.value === job.id}
                onchange={() => choice.pick(job.id)}
            />
            <span>{job.name}<small>{job.line}</small></span>
        </label>
    {/each}
</div>
{#if !project.focus}
    <div class="say"><p>Nothing happens until you choose.</p></div>
{:else if project.pausedAt}
    <div class="say"><p>It is paused. Choose one to go on.</p></div>
{/if}
{#if choice.error}<p class="wrong" role="alert">{stop(choice.error)}</p>{/if}

<style>
    .list {
        margin-top: 16px;
    }
</style>
