<script lang="ts">
    import type { Change } from '../../../src/api/product.ts'
    import { openSheet } from '../lib/router.svelte.ts'
    import { Action, store } from '../lib/store.svelte.ts'
    import { sayTo } from '../lib/say.ts'
    import { capital, headline, stop } from '../lib/words.ts'

    type Props = {
        change: Change
        // Turns it down for good; null when that is not to choose here.
        never?: (() => void) | null
    }
    let { change, never = null }: Props = $props()

    const act = new Action()
    let words = $state('')
    let reply = $state<string | null>(null)
    let { says } = $derived(change)
    let lines = $derived(
        [
            says.what === headline(change) ? change.why : says.what,
            says.ifNo,
            change.proof && `Checked: ${uncapital(change.proof)}`,
            ...change.kept,
            ...change.whys.map((line) => `You said: “${line}”.`),
            change.state === 'ready' || change.state === 'online' ?
                change.ifItGoesWrong
            :   null,
        ].filter((line): line is string => Boolean(line)),
    )
    function uncapital(text: string): string {
        return text.charAt(0).toLowerCase() + text.slice(1)
    }
    const ask = (event: SubmitEvent) => {
        event.preventDefault()
        const text = words.trim()
        if (!text) return
        void act.run(async () => {
            const said = await sayTo(change.projectId, text, change.id)
            reply =
                said.kind === 'repeat' ?
                    'Answer this first, then ask for changes.'
                :   said.text
            words = ''
        })
    }
</script>

{#if reply}
    <p role="status">{stop(reply)}</p>
{:else}
    {#each lines as line (line)}<p>{stop(capital(line))}</p>{/each}
{/if}
{#if !store.lost}
    <form onsubmit={ask}>
        <input
            class="field"
            aria-label="Ask about this"
            placeholder="Ask about this"
            enterkeyhint="send"
            autocomplete="off"
            maxlength="2000"
            bind:value={words}
        />
    </form>
    {#if act.error}<p class="wrong" role="alert">{stop(act.error)}</p>{/if}
{/if}
<p class="ways">
    {#if never}
        <button class="tap" onclick={never}>Don’t ask me this again</button>
    {/if}
    <button class="tap" onclick={() => openSheet('help')}>
        Details for someone who builds apps
    </button>
</p>

<style>
    form {
        max-width: 36em;
        margin-top: 8px;
    }
    .ways {
        display: flex;
        flex-wrap: wrap;
        gap: 6px 24px;
    }
</style>
