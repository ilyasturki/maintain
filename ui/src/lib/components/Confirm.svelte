<script lang="ts">
    import { answer, confirmation } from '../confirm.svelte.ts'
    import Button from './Button.svelte'

    let dialog = $state<HTMLDialogElement>()
    let cancel = $state<HTMLButtonElement>()

    $effect(() => {
        if (!dialog) return
        if (confirmation.open && !dialog.open) {
            dialog.showModal()
            cancel?.focus()
        } else if (!confirmation.open && dialog.open) dialog.close()
    })
</script>

<dialog
    bind:this={dialog}
    aria-labelledby="confirm-title"
    onclose={() => confirmation.open && answer(false)}
    oncancel={() => answer(false)}
>
    <h2 id="confirm-title">{confirmation.title}</h2>
    {#each confirmation.lines as line (line)}
        <p class="muted">{line}</p>
    {/each}
    <div class="two">
        <button
            bind:this={cancel}
            class="cancel"
            type="button"
            onclick={() => answer(false)}
        >
            Cancel
        </button>
        <Button variant="main" onclick={() => answer(true)}>
            {confirmation.yes}
        </Button>
    </div>
</dialog>

<style>
    dialog {
        margin: auto;
        width: min(420px, calc(100vw - 2 * var(--gutter)));
        background: var(--raise);
        color: var(--ink);
        border: 1px solid var(--ink);
        border-radius: 6px;
        padding: 20px;
    }
    dialog::backdrop {
        background: rgb(14 27 36 / 0.5);
    }
    h2 {
        font-size: 1.125rem;
        font-weight: 600;
        margin-bottom: 8px;
        text-wrap: balance;
    }
    .two {
        display: grid;
        grid-template-columns: 1fr 1fr;
        gap: 10px;
        margin-top: 16px;
    }
    .cancel {
        min-height: 48px;
        border: 1px solid var(--ink);
        border-radius: 6px;
        font-weight: 600;
    }
</style>
