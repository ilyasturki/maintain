<script lang="ts">
    import type { FullProject, Reply } from '../lib/contract.ts'
    import { recall, remember } from '../lib/kept.ts'
    import { openSheet } from '../lib/router.svelte.ts'
    import { begin, sayTo } from '../lib/say.ts'
    import { Action, store } from '../lib/store.svelte.ts'
    import { stop } from '../lib/words.ts'

    type Props = {
        project: FullProject
        // A change was started, or nothing could name it.
        begun: (changeId: string | null) => void
    }
    let { project, begun }: Props = $props()

    const act = new Action()
    let key = $derived(`draft:${project.id}`)
    // svelte-ignore state_referenced_locally
    let words = $state(recall(key, ''))
    let reply = $state.raw<Reply | null>(null)
    let title = $state<HTMLElement>()
    $effect(() => remember(key, words))
    $effect(() => {
        if (reply) title?.focus({ preventScroll: true })
    })

    const send = (event: SubmitEvent) => {
        event.preventDefault()
        const text = words.trim()
        if (text)
            void act.run(
                async () => void (reply = await sayTo(project.id, text)),
            )
    }
    const make = (): void =>
        void act.run(async () => {
            if (reply?.kind !== 'repeat') return
            const id = await begin(project.id, words.trim(), reply.token)
            words = ''
            reply = null
            begun(id)
        })
    const again = (): void => {
        words = ''
        reply = null
    }
    const sending = (event: KeyboardEvent) => {
        if (event.key !== 'Enter' || event.shiftKey || event.isComposing) return
        event.preventDefault()
        ;(event.currentTarget as HTMLTextAreaElement).form?.requestSubmit()
    }
    const focused = (node: HTMLElement): void =>
        node.focus({ preventScroll: true })
</script>

{#snippet wrong()}
    {#if act.error}<p class="wrong" role="alert">{stop(act.error)}</p>{/if}
{/snippet}

{#if !project.focus}
    <h1 id="sheet-title" class="big" tabindex="-1">
        Nobody looks after {project.name} yet.
    </h1>
    <div class="btns">
        <button class="btn main" onclick={() => openSheet('job')}>Start</button>
    </div>
{:else if !reply}
    <h1 id="sheet-title" class="big">Ask a question, or for a change.</h1>
    <form onsubmit={send}>
        <textarea
            class="field"
            rows="1"
            aria-label="Your question or change"
            placeholder="Show how long each class lasts"
            autocomplete="off"
            enterkeyhint="send"
            maxlength="4000"
            data-first
            bind:value={words}
            onkeydown={sending}
            {@attach focused}></textarea>
        <div class="btns">
            <button class="btn main" disabled={act.busy || store.lost !== null}>
                {act.busy ? 'One moment' : 'Ask'}
            </button>
        </div>
    </form>
    {@render wrong()}
{:else if reply.kind === 'repeat'}
    <h1
        id="sheet-title"
        class="big"
        class:long={reply.text.length > 70}
        tabindex="-1"
        bind:this={title}
    >
        {reply.text}
    </h1>
    <div class="say">
        <p>
            {project.freedom === 'everything' ?
                'It goes online by itself once it is checked, as you allow.'
            :   'Your customers see nothing until you say yes.'}
        </p>
    </div>
    <div class="btns">
        <button class="btn main" disabled={act.busy} onclick={make}>
            Make it
        </button>
        <button class="btn" onclick={() => (reply = null)}>
            Change the words
        </button>
    </div>
    {@render wrong()}
{:else}
    <h1
        id="sheet-title"
        class="big"
        class:long={words.length > 70}
        tabindex="-1"
        bind:this={title}
    >
        {reply.kind === 'answer' ?
            words.trim()
        :   'No, and nothing was changed.'}
    </h1>
    <div class="say">
        <p>{reply.text}</p>
        {#if reply.kind === 'refused'}<p>You asked: “{words.trim()}”.</p>{/if}
    </div>
    <div class="btns">
        <button class="btn" onclick={again}>Ask something else</button>
    </div>
{/if}

<style>
    .field {
        margin-top: 14px;
    }
</style>
