<script lang="ts">
    import type { GitHub } from '../../../src/api/product.ts'
    import { get } from '../lib/api.ts'
    import { Action } from '../lib/store.svelte.ts'
    import { stop } from '../lib/words.ts'
    import GitHubDoor from '../parts/GitHubDoor.svelte'

    const EVERY_MS = 5000
    let github = $state.raw<GitHub | null>(null)
    const looking = new Action()
    const look = () =>
        looking.run(async () => {
            github = await get<GitHub>('/api/github')
        })
    $effect(() => {
        void look()
        const timer = setInterval(look, EVERY_MS)
        return () => clearInterval(timer)
    })
</script>

<h1 id="sheet-title" class="big" tabindex="-1">
    {!github ? 'GitHub'
    : github.state !== 'connected' ? 'GitHub is not connected.'
    : github.account ? `GitHub is connected as ${github.account}.`
    : 'GitHub is connected.'}
</h1>
{#if github}
    <GitHubDoor {github} changed={look} />
{:else if looking.error}
    <p class="wrong" role="alert">{stop(looking.error)}</p>
{/if}
