<script lang="ts">
    let { command }: { command: string } = $props()
    let copied = $state(false)
    async function copy(): Promise<void> {
        try {
            await navigator.clipboard.writeText(command)
        } catch {
            return
        }
        copied = true
        setTimeout(() => (copied = false), 2000)
    }
</script>

<div>
    <code>{command}</code>
    <button class="lnk" onclick={copy}>{copied ? 'Copied' : 'Copy'}</button>
</div>

<style>
    div {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 12px;
        padding: 6px 14px;
        min-height: 48px;
        border-radius: 6px;
        background: var(--field);
        box-shadow: inset 0 0 0 1px var(--line);
    }
    code {
        overflow-wrap: anywhere;
    }
    button {
        min-width: 52px;
        justify-content: flex-end;
        flex: none;
        font-size: 0.8125rem;
    }
</style>
