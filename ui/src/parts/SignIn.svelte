<script lang="ts">
    import { onMount } from 'svelte'
    import type { WayIn } from '../../../src/api/product.ts'
    import { SigningIn } from '../lib/sign-in.svelte.ts'
    import { stop } from '../lib/words.ts'

    type Props = { way: Exclude<WayIn, 'key'>; done: () => void }
    let { way, done }: Props = $props()

    // svelte-ignore state_referenced_locally
    const signing = new SigningIn(way, done)
    let name = $derived(way === 'claude' ? 'Claude' : 'ChatGPT')
    let at = $derived(signing.at)
    let opened = $state(false)
    let typed = $state('')
    let copied = $state(false)

    onMount(() => {
        void signing.begin(false)
        // A page kept in memory by the browser no longer follows its sign-in.
        const back = (event: PageTransitionEvent): void => {
            if (event.persisted) location.reload()
        }
        addEventListener('pagehide', signing.leave)
        addEventListener('pageshow', back)
        return () => {
            removeEventListener('pagehide', signing.leave)
            removeEventListener('pageshow', back)
            signing.stop()
        }
    })
    const again = (): void => {
        opened = false
        typed = ''
        void signing.begin(true)
    }
    const send = (event: SubmitEvent): void => {
        event.preventDefault()
        const code = typed.trim()
        if (code) void signing.giveCode(code)
    }
    const copy = async (): Promise<void> => {
        try {
            await navigator.clipboard.writeText(at?.code ?? '')
            copied = true
        } catch {}
    }
</script>

{#if at?.step === 'failed' || (!at && signing.act.error)}
    <p class="wrong" role="alert">
        {stop(at?.sentence ?? signing.act.error ?? '')}
    </p>
    <div class="btns">
        <button class="btn main" onclick={again}>Start again</button>
    </div>
{:else if !at}
    <p role="status">Getting {name}’s page ready…</p>
{:else if at.step === 'checking' || at.step === 'done'}
    <p role="status">{name} is checking…</p>
{:else}
    {#if way === 'claude'}
        <p>
            Claude’s own page opens. Sign in there, copy the code it gives you,
            and come back here with it.
        </p>
    {:else}
        <p>ChatGPT’s own page opens. Sign in there, and type this code:</p>
        <p class="code">
            <b>{at.code}</b>
            <button class="tap" onclick={copy}>
                {copied ? 'Copied' : 'Copy'}
            </button>
        </p>
        <p>
            If it says codes are not allowed, turn on device code login in the
            security settings of ChatGPT, then start again.
        </p>
    {/if}
    <div class="btns">
        <a
            class="btn"
            class:main={!opened || way === 'chatgpt'}
            href={at.link}
            target="_blank"
            rel="noreferrer"
            onclick={() => (opened = true)}
        >
            Open {name}’s page
        </a>
    </div>
    {#if way === 'claude'}
        <form onsubmit={send}>
            <label>
                <span>The code Claude gave you</span>
                <input
                    class="field"
                    autocomplete="off"
                    autocapitalize="off"
                    spellcheck="false"
                    enterkeyhint="go"
                    bind:value={typed}
                />
            </label>
            <button
                class="btn"
                class:main={opened}
                disabled={signing.act.busy || !typed.trim()}
            >
                Continue
            </button>
        </form>
        {#if signing.act.error}
            <p class="wrong" role="alert">{stop(signing.act.error)}</p>
        {/if}
    {:else if opened}
        <p role="status">This page goes on by itself once ChatGPT says yes.</p>
    {/if}
{/if}

<style>
    p {
        margin-top: 10px;
        text-wrap: pretty;
    }
    .code {
        display: flex;
        align-items: baseline;
        flex-wrap: wrap;
        gap: 6px 18px;
    }
    .code b {
        font-size: 1.9375rem;
        letter-spacing: 0.04em;
        line-height: 1.3;
        user-select: all;
    }
    form {
        max-width: 24em;
        margin-top: 24px;
    }
    form .btn {
        margin-top: 14px;
    }
</style>
