<script lang="ts">
    import Button from './Button.svelte'

    let {
        label,
        confirm,
        busy = false,
        onsubmit,
        oncancel,
    }: {
        label: string
        confirm: string
        busy?: boolean
        onsubmit: (reason: string) => void
        oncancel: () => void
    } = $props()

    let reason = $state('')
    let field = $state<HTMLInputElement>()

    $effect(() => field?.focus())

    function submit(event: SubmitEvent) {
        event.preventDefault()
        if (!busy) onsubmit(reason.trim())
    }
</script>

<form onsubmit={submit}>
    <label>
        <span class="faint">{label}</span>
        <input
            bind:this={field}
            bind:value={reason}
            type="text"
            maxlength="500"
            autocomplete="off"
            enterkeyhint="done"
            placeholder="Optional"
            onkeydown={(event) => {
                if (event.key === 'Escape') {
                    event.stopPropagation()
                    oncancel()
                }
            }}
        />
    </label>
    <div class="two">
        <Button onclick={oncancel}>Cancel</Button>
        <Button
            variant="main"
            disabled={busy}
            why="Working on it"
            onclick={() => onsubmit(reason.trim())}
        >
            {confirm}
        </Button>
    </div>
</form>

<style>
    form {
        display: grid;
        gap: 10px;
    }
    label {
        display: grid;
        gap: 4px;
    }
    input {
        min-height: 48px;
        border: 1px solid var(--ink);
        border-radius: 6px;
        background: var(--raise);
        padding: 0 12px;
        font-size: 1rem;
        width: 100%;
    }
    .two {
        display: grid;
        grid-template-columns: 1fr 1fr;
        gap: 10px;
    }
</style>
