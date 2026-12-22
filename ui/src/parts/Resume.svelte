<script lang="ts">
    import { post } from '../lib/api.ts'
    import { Action, putHome } from '../lib/store.svelte.ts'
    import { stop } from '../lib/words.ts'

    const act = new Action()
    const resume = () =>
        act.run(async () =>
            putHome(await post<'/api/home/resume'>('/api/home/resume', null)),
        )
</script>

<button class="btn solid" disabled={act.busy} onclick={resume}>Resume</button>
{#if act.error}<p class="wrong" role="alert">{stop(act.error)}</p>{/if}
