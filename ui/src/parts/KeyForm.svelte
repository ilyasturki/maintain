<script lang="ts">
    import { post } from '../lib/api.ts'
    import { Action, loadHome } from '../lib/store.svelte.ts'
    import { stop, usd } from '../lib/words.ts'

    let { dailyUsd, done }: { dailyUsd: number; done: () => void } = $props()

    const PAGES = [
        ['Claude', 'https://platform.claude.com/settings/keys'],
        ['ChatGPT', 'https://platform.openai.com/api-keys'],
    ] as const
    const act = new Action()
    let key = $state('')

    const send = (event: SubmitEvent): void => {
        event.preventDefault()
        void act.run(async () => {
            await post<'/api/ways-in/key'>('/api/ways-in/key', { key }, 45)
            key = ''
            await loadHome()
            done()
        })
    }
</script>

<p>
    Make it on their page, with a card. You pay them for each piece of work, on
    top of any plan you have. It stops for the day at {usd(dailyUsd)}.
</p>
<div class="btns">
    {#each PAGES as [name, href] (name)}
        <a class="btn" {href} target="_blank" rel="noreferrer">
            Make a {name} key
        </a>
    {/each}
</div>
<form onsubmit={send}>
    <label>
        <span>Your key</span>
        <input
            class="field"
            type="password"
            autocomplete="off"
            autocapitalize="off"
            spellcheck="false"
            enterkeyhint="go"
            bind:value={key}
        />
    </label>
    <button class="btn main" disabled={act.busy || !key.trim()}>
        {act.busy ? 'Checking it' : 'Use this key'}
    </button>
</form>
{#if act.error}<p class="wrong" role="alert">{stop(act.error)}</p>{/if}

<style>
    p {
        margin-top: 10px;
        text-wrap: pretty;
    }
    form {
        max-width: 24em;
        margin-top: 24px;
    }
    form .btn {
        margin-top: 14px;
    }
</style>
